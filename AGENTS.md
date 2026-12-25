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

### Slow downloads

When a download (packages, browsers, Docker images, release files) is too slow, you may use the host's fast proxy. Set it in a subshell so that it applies only to that download:

```bash
(
  export http_proxy=http://192.168.3.36:7897
  export https_proxy=http://192.168.3.36:7897
  <download command>
)
```

`docker compose build` does not pick these up for its build steps; pass them with `--build-arg http_proxy=... --build-arg https_proxy=...`.

Check the speed early instead of waiting for a long timeout. If a download is still clearly too slow, or the proxy does not work, stop it and report to the user.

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
- **AI registry and tasks** (`src/lib/ai/`): all LLM calls go through Vercel AI SDK 7 (`ai`, `@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/openai-compatible`). Each user manages multiple `AIProvider` / `AIModel` rows and per-task defaults (`AITaskSetting`: `chat`, `summary`, `translation`, `briefing`, `suggestions`; `instructions` stores the task's user additional instructions, empty by default; briefing scoring uses `summary` task model). `listProviders` / `resolveTaskModel` in `registry.ts` call `ensureRegistry(userId)` (`legacy-migration.ts`) to sync read-only `source = "server"` rows from instance keys / env vars and lazily migrate legacy columns once (guarded by `AISettings.registryMigratedAt`). `effort.ts` maps unified `off | low | medium | high` levels to provider options and adds a `reasoningAllowance` to task output limits. `summarizer.ts` runs all non-chat tasks through `runTask(userId, task, ...)`; `digest-service.ts` builds on it.
- **Model capability catalog** (`src/lib/ai/catalog/`): `snapshot.json` holds a trimmed offline snapshot of major providers from models.dev (refresh and commit with `npx tsx scripts/oneoff/update-model-catalog.ts`). `/api/cron/cleanup` refreshes the full catalog into `AppSettings.modelCatalog` daily; `lookupCapabilities` prefers the runtime copy and falls back to `snapshot.json`.
- **ChatGPT plan connection** (`src/lib/ai/chatgpt-plan/`, provider kind `chatgpt-plan`): one per user (enforced by a partial unique index), tokens, issued client ID, host ID, status and pending sign-in encrypted in `ChatGPTPlanConnection` with the `settings.ts` helpers; OpenAI hosts are fixed constants (loopback env overrides only when `NODE_ENV !== "production"`). Requires exactly one user before every model request, model listing and token refresh; a second user pauses use. Sign-in opens `auth.openai.com` through a server redirect and the user pastes the `http://127.0.0.1:1455/auth/callback?...` URL back (state checked first, single-use encrypted pending sign-in, PKCE S256, ID token signature/iss/aud/exp/nonce and `chatgpt.tokens.use.direct` scope). Refresh holds a `FOR UPDATE` row lock, re-reads, refreshes only if still needed, and writes rotated tokens together (8s network timeout inside a 20s transaction); terminal refresh errors clear tokens and set `needs_reconnect`, while `invalid_client`/network errors keep them. The thin fetch adapter around `@ai-sdk/openai` forces `store:false`/`stream:true`/`include:reasoning.encrypted_content`, strips unsupported fields, groups tools in the `feed2040` namespace, collects streams for non-streaming calls, and requires `response.completed`. Plan errors (`PlanError`) never fall back to another provider. Scheduled briefings using a plan model (scoring uses the summary task, writing the briefing task) require the user's explicit consent (`ChatGPTPlanConnection.scheduledUseAllowedAt`, off by default, cleared on disconnect and account change, kept through same-account reconnect and `needs_reconnect`; manual briefings always run); without it they are skipped as `plan-skipped` and settings shows a hint. A usage limit during writing stops further requests: written items are saved with `Digest.incompleteReason = "usage_limit"` (shown on web and Telegram), while nothing written is a failure. A failed scheduled plan slot waits for the next one (`AISettings.lastPlanFailedSlot` on the web; Telegram keeps `lastDigestSentDate` claimed). `briefing-notice.ts` sends one claimed Telegram/push notice per reason (`multiple_users` → `reauthorization_required` → `usage_limit`; stored in `ChatGPTPlanConnection.briefingNoticeReasons` under the row lock, released if no channel delivered, earlier gates cleared by later failures, all reasons cleared by a complete saved briefing and auth reasons only by an incomplete one; the web cron tick clears `multiple_users` when one user remains). Mock test: `npx tsx scripts/oneoff/chatgpt-plan-test.ts` (refuses non-`_test` or port-5432 databases).
- **Assistant conversations** (`src/lib/ai/conversation/`, `src/lib/ai/tools/`, `/api/chat`, `/api/conversations/**`, `src/components/assistant/`): multi-turn streaming conversations persisted with `Conversation` (`allowedTools`: article-state tools allowed for the rest of the conversation), `ConversationMessage`, `ConversationContextItem` (plain-text article snapshots via cheerio, `articleId` set null on delete, cached `estimatedTokens`), `ConversationCompaction` (`throughMessageId` cascades when discarded, summary + model + summed usage), and `ConversationToolApproval` (one row per approval request or automatically executed action: `toolCallId`, `toolName`, `input`, server-built `preview`, `order`, `status` pending/executing/done/failed/rejected/unknown, `result`, `error`, `answeredAt`; `answeredAt` stays null for auto rows). Each context item belongs to the user message it was sent with (`messageId`, cascade with the message; legacy NULL rows belong to the first user message). `src/lib/ai/tools/` holds `TOOL_REGISTRY` (`name`, `kind: "read" | "action"`, optional `inputSchema`): read tools (`search_articles` over extended `buildArticleWhere`, `read_article` with transient `scrapeFullText` fallback and offset pagination bounded to ~8k tokens, `fetch_url`, `list_feeds`, `list_categories`, `list_tags`, `list_highlights`), action tools (`tag_articles`, `bookmark_articles`, `mark_articles_read` with 1–50 explicit article IDs; `subscribe_feed` feed URLs only with existing category IDs; `create_alert_rule` notification-only) and no delete tools. `registry.ts` wraps every tool with the fail-closed gate in `gate.ts`: the stream's `toolApproval` callback (`approvals.ts`) validates ownership/constraints, builds the server preview, and records an `auto` / `pending` / `invalid` decision per `toolCallId` (duplicate IDs invalid); an action or `fetch_url` execute refuses unless the map says `auto`. Auto actions under `Conversation.allowedTools` (only the three article-state tools) create an `executing` row before the write and update it to `done`/`failed` after. `fetch_url` uses `safeFetchText`, caches per reply, finds feed URLs with `extractFeedUrlsFromHtml` from the same HTML, pages readable text (refactored `extractReadableHtmlFromHtml`), rate-limits 20 fetches/user/5 min, and runs without approval only when `known-url.ts` finds the exact normalized URL (no `#` fragment) as an article URL, a link extracted from article content/summary, or a URL in a user message of this conversation (never domain/prefix matching, never fetched pages/model text). `library-actions.ts` is the shared server-only write module for article tags/bookmarks/read state, feed subscription and alert-rule creation (ownership checks, validation, `cacheDel("sidebar:*")`) used by both the HTTP routes and the action tools. Every tool charges its result to the shared per-step budget (`ToolContext.stepBudget`), sanitizes/tags untrusted output, never creates `ConversationContextItem` rows, and gets projected to compact previews in `GET /api/conversations/[id]`, which also returns each message's full `estimatedTokens`, `approvals` (preview/status only), and `hasExecutedActions` (rows `done`/`unknown`). `budget.ts` is the pure client-safe source of truth for token estimation, compaction threshold, context-item truncation, retained turns, step counting (`countToolSteps` from `stepIndex`), instructions (including actions/approval rules) and prompt chunking; `compaction.ts` keeps tool calls/shortened results. `POST /api/chat` runs a `streamText` tool loop capped at `MAX_TOOL_STEPS` (10) via `prepareStep` plus a final `toolChoice: "none"` step, tees `result.stream` so generation persists after disconnect, and accepts actions `send` (default), `edit`, `regenerate`, and `answer`. A reply that stops at `user-approval` persists status `awaiting_approval` + pending rows; it is not busy, does not expire, and is abandoned only when approval is resolved. `action: "answer"` (`{conversationId, messageId, approvalId, decision: approve|reject|allow}`) claims rows atomically (status pending→executing/rejected; `allow` also adds the tool to `Conversation.allowedTools` and claims other pending same-tool calls), executes immediately from the stored row input, appends the tool result, and when no pending rows remain checks the rate limit and original model/effort, rebuilds the continuation prompt from history plus the same assistant message step by step (`buildContinuationAssistantMessages` preserves reasoning and `providerMetadata` as `providerOptions` — needed by Anthropic/OpenAI/DeepSeek), and streams the continuation into the same assistant message (tokens summed, step numbering continues, limit flags ORed). Sending a new message rejects all pending rows in the send transaction (prompt built with those rejections, message becomes `complete`); edit/regenerate/delete cascade discarded rows without undoing executed actions, and manual compaction returns 409 while a message waits. `recovery.ts` (run in conversation GET and before chat requests, only when no in-process generation is active) marks `executing` rows `unknown` with an in-place error tool result, reconciles executed-action rows missing from parts (including stale/lost streaming messages), sets a waiting message with nothing pending to `error`, and expires `streaming` messages older than 10 minutes measured from `streamingStartedAt ?? createdAt` (never active/awaiting messages). Client (`ConversationView.tsx`, `ApprovalCard.tsx`, `ToolStepCard.tsx`) renders approval cards only from server previews (full URLs wrapping, collapsible full title lists, no editable parameters), streams the last approval answer through `useChat` into the same bubble, sends earlier answers by plain fetch, handles JSON/stream cross-tab mismatches by reloading/polling, disables card buttons while busy, shows a “sending rejects pending requests” hint, disables compact while waiting, and merges the executed-actions warning into the existing discard confirmation. `POST /api/conversations/[id]/compact` triggers manual compaction (refused while awaiting), and `GET /api/conversations/[id]` returns effective compaction, lazily backfilled item tokens, and live `activity`. `GET /api/articles/search` powers the composer `@` picker; `/feeds?articleId=<id>` opens cited articles in-app. **Known limitation:** active generations/compactions/answers live in an in-process registry (`active.ts`) holding an `AbortController`, phase, pending request and completion promise per conversation, so `stop` and `activity` only work within a single process/container; answers are serialized per conversation.
- **Agents and custom instructions** (`src/lib/ai/agents.ts`, `/api/agents`, `src/lib/ai/agents-shared.ts`, `src/lib/ai/tools/catalog.ts`, `src/components/settings/AgentsSection.tsx`): an `Agent` belongs to one user and stores name, icon, prompt, default model/effort, tool allow list and starter prompts. The Reading assistant is a code constant, not a database row: no prompt, no default model, every current tool. `Conversation.agentId` references an agent (set null on delete) and `agentName` remembers a deleted agent's name; `Agent` delete stores the name on its conversations first. `loadConversationAgent` / `loadConversationAgentById` resolve the effective agent fresh on every chat/edit/regenerate/answer request (deleted agent or missing model falls back to Reading assistant/next model precedence). The tool allow list filters stored names against `TOOL_REGISTRY` (unknown names ignored, new tools never added) and is passed to `buildToolSet` and enforced fail-closed in `approvals.ts` and `gate.ts`; answering an approval re-checks the agent's current tools and fails the row without executing or adding it to `Conversation.allowedTools` if disabled. `Conversation.allowedTools` never overrides a disabled agent tool. When an agent has no tools, history is flattened like a non-tool model; a continuation with real tool parts keeps only the needed definitions and uses `toolChoice: "none"` (needed for Anthropic). `buildConversationInstructions` in `budget.ts` is the pure client/server instruction builder: base (identity, date, security, tool/approval rules for only the agent's actual tools, citations, concision) → `AISettings.customInstructions` → agent prompt → answer language; each user layer is a labelled tag with `neutralizeTag` applied. Custom instructions apply to conversations only, not tasks/title/compaction. `checkInstructionsFit` rejects instructions that leave no prompt room (400 `instructions_too_long`) before writes. Model precedence is manual picker > last reply model/effort > agent default model/effort > `chat` task default (`resolveChatModelWithPrecedence` in `registry.ts`, used by chat and manual compaction; continuation keeps its original model/effort); deleted/unusable fallback candidates are skipped, an explicitly requested missing model is 404. The client-safe tool catalog is validated against `TOOL_REGISTRY` at server startup (and type-checked), the assistant picker/starters live in `ConversationView.tsx`, and Settings agent/custom-instruction saves dispatch the window event `assistant:agents-changed` so the open assistant refreshes agents/settings without a page reload.
- **Preset commands and task additional instructions** (`src/lib/ai/preset-commands-shared.ts`, `src/lib/ai/preset-commands.ts`, `/api/preset-commands/**`, `src/components/settings/PresetCommandsSection.tsx`, `src/lib/ai/task-instructions-shared.ts`): a `PresetCommand` belongs to one user (`name` 1–40 characters, single line, no `/`; unique per user via normalized `nameKey`; `prompt` 1–4000 characters; max 50; ordered by `position`). The built-ins are ordinary rows seeded once when `User.presetCommandsSeededAt` is null inside `withRegistryLock` (never restored automatically; Restore built-in commands only adds missing normalized names and never overwrites existing ones, rejecting as a whole if it would exceed 50). Every preset write locks the user row; list/create/update/delete/restore ensure seeding first, and create/restore check the limit and next position inside the lock. The assistant composer `/` menu filters locally by `nameKey` and inserts the prompt as editable text. Task additional instructions (`TASK_INSTRUCTIONS_MAX = 4000`) live on `AITaskSetting.instructions`; callers read them explicitly with `getTaskInstructions` and pass them to `withAdditionalInstructions` (never injected inside `runTask`, so `summary` instructions reach only `summarizeArticle`, not conversation titles or briefing scoring; `briefing` instructions drive both scoring and digest writing; `translation` and `suggestions` use their own task; `chat` rejects non-empty values and uses Custom instructions). With no instructions set the built-in prompts are unchanged; additional instructions never change output format, language or untrusted-content rules.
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
