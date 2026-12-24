# AGENTS.md

This file provides guidance to any AI agents when working with code in this repository.

## Project

Feed2040 is a self-hosted, multi-user RSS reader (Next.js 16 App Router, React 19, TypeScript) with AI summaries/briefings and a multi-turn assistant over OpenAI, Anthropic, and OpenAI-compatible APIs (via the Vercel AI SDK), Telegram delivery, web push and a Fever API for third-party reader apps. Stack: PostgreSQL 16 + Prisma 7 (with the `pg` driver adapter), Redis 7, Auth.js v5 (credentials + JWT), shadcn/ui on Base UI, Tailwind 4.

## Commands

npm is the package manager (`package-lock.json`; the Dockerfile runs `npm ci`).

```bash
npm run dev                                   # dev server on :3000
npm run build                                 # production build (output: standalone)
npm run lint                                  # ESLint (flat config, eslint-config-next)
npx tsc --noEmit                              # type-check
npx prisma generate                           # regenerate client after editing prisma/schema.prisma
node --env-file=.env scripts/migrate.js       # apply migrations to DATABASE_URL
docker compose up -d                          # full stack (db, redis, app)
docker compose exec app node scripts/reset-password.js <user> <pass>
```

There is no test suite. Verify changes with lint, `tsc --noEmit` and by running the app.

For local development without Docker, use Node.js 26 and run Postgres and Redis yourself. A local `docker-compose.override.yml` (gitignored) exposes them on 127.0.0.1:5432/6379. `.env` needs `DATABASE_URL`, `REDIS_URL`, `NEXTAUTH_SECRET` and `CRON_SECRET` (≥16 chars, not a known weak value, or cron auth refuses it).

## Architecture

### Processes
In the container, `docker-entrypoint.sh` waits for the DB, runs `scripts/migrate.js`, then starts two plain-Node background workers next to `server.js`:
- `scripts/cron-refresh.js` hits the app's own HTTP endpoints with `Authorization: Bearer $CRON_SECRET`: `/api/cron/refresh` on the feed interval (read from `/api/settings/refresh`), `/api/cron/cleanup` daily, and `/api/cron/digest` (Telegram) plus `/api/cron/web-digest` every minute. The per-user schedule decision ("is a slot due?") lives in the route via `src/lib/schedule.ts`, not in the worker.
- `scripts/telegram-poll.js` long-polls Telegram for every user's bot token (fetched from `/api/internal/telegram-token`) and forwards each update to `/api/telegram/webhook` with an `x-webhook-secret` header. No public URL is needed.

All scheduled and background work therefore goes through API routes guarded by `verifyCronAuth` (`src/lib/cron-auth.ts`). `npm run dev` does **not** start these workers. To exercise them locally, run the scripts by hand or call the routes with the bearer token.

### Migrations
`scripts/migrate.js` is a custom runner. It applies `prisma/migrations/*/migration.sql` in name order with `pg` and records each in `_prisma_migrations`. It does not use the Prisma CLI or compare checksums. Migrations are hand-written SQL in a new timestamped folder (`YYYYMMDDHHMMSS_name/migration.sql`). Keep them idempotent (`IF EXISTS` / `IF NOT EXISTS`) and keep `schema.prisma` in sync by hand. Never edit a migration that has already shipped.

### Request pipeline and auth
- `src/proxy.ts` (Next 16's replacement for middleware) redirects requests without a session cookie to `/login` and enforces an Origin/Referer CSRF check on non-GET requests. Routes that authenticate in another way (cron, internal, Telegram webhook, Fever, setup, health) are listed in `PUBLIC_PATHS` / `CSRF_EXEMPT_PREFIXES`. A new route of that kind must be added there.
- API route handlers call `auth()` from `src/lib/auth.ts` themselves and scope every query to `session.user.id` (for example `feed: { userId }`). Admin-only routes use `requireAdmin()` from `src/lib/admin.ts`. Responses follow `{ data: ... }` or `{ error: string }` with a status code.

### Data model notes
- All data is per user: feeds, categories, tags, AI settings and the Telegram bot belong to a user. Read state is a `ReadArticle` row per user/article.
- Saved links ("read it later") are articles in a per-user **system feed** (`Feed.isSystem`). `buildArticleWhere` in `src/lib/article-scope.ts` is the single source of truth for which articles a view contains. The article list, its counters and "mark all read" all use it, so change view or filter logic there.
- User secrets (AI keys, Telegram tokens) and app settings are AES-256-GCM encrypted in `src/lib/settings.ts`. The key is derived from `NEXTAUTH_SECRET` + `ENCRYPTION_SALT`, so changing either makes stored secrets unreadable.
- `prisma` from `src/lib/prisma.ts` is a lazy Proxy singleton. Import it, don't construct a `PrismaClient`.

### Caching and rate limiting
`src/lib/redis.ts` provides `cacheGet` / `cacheSet` / `cacheDel(pattern)`. These calls become no-ops if `REDIS_URL` is unset or Redis errors. The sidebar counts are cached under `sidebar:*`, so any mutation that changes read state, feeds, categories or tags must call `cacheDel("sidebar:*")`. `src/lib/rate-limit.ts` is Redis-backed.

### Feeds, AI and delivery
- `src/lib/rss/`: `refresh.ts` fetches and stores feeds, `parser.ts` / `scraper.ts` parse feeds and fetch full text, `alerts.ts` runs alert rules and saved-search alerts after both cron and manual refreshes, `opml.ts` handles import and export.
- **Outbound fetches of user-supplied URLs must go through `safeFetchText` in `src/lib/utils/safe-fetch.ts`.** It guards against SSRF with DNS checks, re-validates every redirect and pins the IP. It is server-only.
- **AI registry and tasks** (`src/lib/ai/`): all LLM calls go through Vercel AI SDK 7 (`ai`, `@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/openai-compatible`). Each user manages multiple `AIProvider` / `AIModel` rows and per-task defaults (`AITaskSetting`: `chat`, `summary`, `translation`, `briefing`, `suggestions`; briefing scoring uses `summary`). `listProviders` / `resolveTaskModel` in `registry.ts` call `ensureRegistry(userId)` (`legacy-migration.ts`) to sync read-only `source = "server"` rows from instance keys / env vars and lazily migrate legacy columns once (guarded by `AISettings.registryMigratedAt`). `effort.ts` maps unified `off | low | medium | high` levels to provider options and adds a `reasoningAllowance` to task output limits. `summarizer.ts` runs all non-chat tasks through `runTask(userId, task, ...)`; `digest-service.ts` builds on it.
- **Model capability catalog** (`src/lib/ai/catalog/`): `snapshot.json` holds a trimmed offline snapshot of major providers from models.dev (refresh and commit with `npx tsx scripts/oneoff/update-model-catalog.ts`). `/api/cron/cleanup` refreshes the full catalog into `AppSettings.modelCatalog` daily; `lookupCapabilities` prefers the runtime copy and falls back to `snapshot.json`.
- **Assistant conversations** (`src/lib/ai/conversation/`, `src/lib/ai/tools/`, `/api/chat`, `/api/conversations/**`, `src/components/assistant/`): multi-turn streaming conversations persisted with `Conversation`, `ConversationMessage`, `ConversationContextItem` (plain-text article snapshots via cheerio, `articleId` set null on delete, cached `estimatedTokens`), and `ConversationCompaction` (`throughMessageId` cascades when discarded, summary + model + summed usage). Each context item belongs to the user message it was sent with (`messageId`, cascade with the message; legacy NULL rows belong to the first user message). `src/lib/ai/tools/` holds the tool registry (`TOOL_REGISTRY`, each entry with a stable `name` and `kind: "read" | "action"`): PR 1 registers read-only library tools (`search_articles` over extended `buildArticleWhere`, `read_article` with transient `scrapeFullText` fallback and offset pagination bounded to ~8k tokens, `list_feeds`, `list_categories`, `list_tags`, `list_highlights`). Every tool charges its result to the shared per-step budget (`ToolContext.stepBudget`; lists use `fitItemsToBudget`), so a new tool must do the same. Tool results are sanitized/tagged as untrusted external data, never create `ConversationContextItem` rows, and are projected down to compact previews in `GET /api/conversations/[id]`, which also returns each message's full `estimatedTokens` for the client's context meter. `budget.ts` is the pure client-safe source of truth for token estimation (including tool parts and trailing-text anchoring on `ConversationMessage.lastStepInputTokens`), the compaction threshold (`min(85%, context - maxOutputTokens)`), context-item truncation, retained turn range, step counting (`countToolSteps`, derived from `stepIndex` on stored `tool-call` parts), and prompt chunking; `compaction.ts` keeps tool calls and shortened results. `POST /api/chat` runs a `streamText` tool loop (when `AIModel.supportsTools` is true) capped at `MAX_TOOL_STEPS` (10) tool steps via `prepareStep` plus one final `toolChoice: "none"` summary step (persisting `toolStepLimitReached` / `budgetLimitReached`), and checks remaining context budget before each step with no mid-reply compaction. `consumeAndPersist` stores `reasoning` (including empty-text blocks with `providerMetadata` such as Anthropic `redacted_thinking`), `text`, `tool-call`, and `tool-result` parts with `providerMetadata` and `stepIndex` in order; `prompt.ts` pairs every tool call with its result (synthesizing an interrupted error result for stopped/failed replies), omits reasoning and cross-provider metadata when replaying earlier completed turns, and flattens tool history to text for models without tool support. `POST /api/chat` accepts a zod-validated `action` (`send` default, `edit`, `regenerate`): edit updates its user message in place and explicitly deletes compactions covering `seq >= edited`, regenerate deletes compactions/messages at `seq >= target`; both perform all writes in one transaction after model resolution, compaction, and prompt building (max 10 articles per message; `truncatedItemIds` records items cut to fit the 50% context budget). `POST /api/conversations/[id]/compact` triggers manual compaction regardless of threshold, and `GET /api/conversations/[id]` returns the effective compaction, item `estimatedTokens` (lazily backfilling NULLs without loading content on normal polls), and live `activity` (`compacting` | `generating` + pending request). `GET /api/articles/search` powers the composer `@` article picker (title/feed-title match, saved links included, no content returned), and `/feeds?articleId=<id>` opens cited articles (including saved links) in-app without closing the conversation, showing `Original deleted` on 404. `POST /api/chat` tees `result.stream` so generation completes and persists usage/parts even if the client disconnects; the UI polls `activity` while a request is pending and the full conversation while server work runs. **Known limitation:** active generations and compactions live in an in-process registry (`active.ts`) holding an `AbortController`, phase, pending request, and completion promise per conversation, so `POST /api/conversations/[id]/stop` (which waits for the aborted generation or compaction to settle) and `activity` only work within a single process / container.
- The Telegram bot (Telegraf) and its digest formatting are in `src/lib/telegram/`.
- Time-of-day features (briefing slots, "Today") are timezone-aware through `src/lib/timezone.ts`.

### Docker build
The runner image copies only `.next/standalone` plus an explicit list of `node_modules` packages that the plain-Node scripts need at runtime (pg, Prisma, ioredis, bcryptjs and their dependencies). If you add a runtime dependency to a file in `scripts/`, add it to the `COPY` list in the `Dockerfile`. `scripts/oneoff/` is the exception: dev-only TypeScript maintenance scripts that import from `src/`, run on the host with `npx tsx --env-file=.env scripts/oneoff/<name>.ts`. They are not in the image and need no `COPY` entry. Packages that must stay external to the Next bundle go in `serverExternalPackages` in `next.config.ts`.

## Conventions

- Commit messages use a `type: Sentence-case summary` style (`feat:`, `fix:`, `ui:`, `docs:`, `chore:`, `build:`).
- UI components come from shadcn/ui in `src/components/ui` (Base UI primitives, `components.json`). Import with the `@/` alias for `src/`.

## Agent skills

### Issue tracker

Issues live in GitHub Issues on the fork `Old-Guardian/rss-reader` (not upstream), via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
