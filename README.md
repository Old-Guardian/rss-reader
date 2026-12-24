<p align="center">
  <img src="https://img.shields.io/badge/Next.js-16-black?style=for-the-badge&logo=next.js" />
  <img src="https://img.shields.io/badge/TypeScript-5-blue?style=for-the-badge&logo=typescript" />
  <img src="https://img.shields.io/badge/PostgreSQL-16-336791?style=for-the-badge&logo=postgresql&logoColor=white" />
  <img src="https://img.shields.io/badge/Docker-Ready-2496ED?style=for-the-badge&logo=docker&logoColor=white" />
  <img src="https://img.shields.io/badge/License-MIT-green?style=for-the-badge" />
</p>

# rss-reader

<p align="center">
  <strong>English</strong> | <a href="README_CN.md">简体中文</a>
</p>

**A self-hosted, AI-powered RSS reader with daily briefings, translation, Telegram delivery and a fast three-panel interface.**

Built on [Feed2040](https://github.com/0xhav0c/Feed2040), `rss-reader` collects your feeds, summarizes and ranks articles with OpenAI, Anthropic, or any OpenAI-compatible model, writes daily briefings, includes a tool-using multi-turn reading assistant, and sends alerts and briefings to Telegram or your browser — all on your own server.

> Chinese documentation (installation, deployment, and architecture): [Wiki](https://github.com/Old-Guardian/rss-reader/wiki)

---

## Features

**Reading**
- **Three-panel reader** — sidebar, article list and a full-width reading pane, with reader mode, adjustable font size and read-aloud.
- **Full text** — fetch the complete article for feeds that only publish excerpts (per feed).
- **Translation** — translate any article into 12 languages; uses Google Translate and falls back to your AI model.
- **Highlights** — highlight passages while reading and export them as Markdown (Obsidian-friendly).
- **Library** — bookmarks plus saved links: keep any web page for later, also from a bookmarklet.
- **Organize & find** — nested categories with colors and icons, tags, saved searches, Unread/Today filters and related articles.
- **Share** — copy or download an article as Markdown or plain text, or use the system share sheet.
- **Keyboard first** — ⌘K / Ctrl+K command palette and single-key shortcuts.

**AI** (OpenAI, Anthropic, or any OpenAI-compatible API: Ollama, OpenRouter, LiteLLM, …)
- **Global assistant sidebar** — multi-turn, streaming conversations (`i` shortcut or toolbar button; full-screen drawer on mobile) that persist across reloads and keep generating even if you close the tab.
- **Assistant tools & approvals** — read-only library tools (search/read articles, list feeds/categories/tags/highlights), restricted `fetch_url` (auto-approved only for exact known URLs), and action tools (tag, bookmark, mark read/unread, subscribe feed, create notification-only alert rules) behind explicit user approval cards. No delete tools.
- **Custom agents & instructions** — create custom agents with their own prompts, default model/reasoning effort, tool allow lists, and starter prompts, alongside global conversation custom instructions.
- **Context management** — attach up to 10 article snapshots per message with `@`, track context usage, compact older turns automatically or manually, and edit or regenerate messages.
- **Preset commands** — pick reusable prompts with `/` in the assistant composer, edit them before sending, and manage your own commands in Settings. Agents can also offer starter prompts on the empty page.
- **Summaries & translation fallback** — summarize articles and translate when free translation is unavailable.
- **Daily briefings** — scheduled, importance-ranked briefings, optionally limited to certain categories.
- **Suggestions** — tag and category suggestions for articles and feeds.
- **Per-task model & reasoning defaults** — connect multiple providers, enable multiple models with models.dev capability metadata (overridable manually), and pick models and reasoning effort per task, with optional additional instructions for summaries, translation, daily briefings and suggestions.

**Alerts & delivery**
- **Alert rules** — keyword rules that notify you and can also mark as read, bookmark or tag matching articles.
- **Browser notifications** — web push on desktop and mobile (installable as a PWA).
- **Telegram bot** — alerts, scheduled briefings and on-demand `/digest`.

**Your data**
- **Import & export** — OPML in and out, JSON backup, Markdown export of highlights.
- **Reader apps** — sync with Reeder, Readrops, Fluent Reader, Read You and other Fever-API clients.
- **Housekeeping** — feed health with retry, automatic article retention, overview of reading stats.
- **Multi-user** — each user has their own feeds, AI providers/keys and Telegram bot; admins manage accounts and sign-ups.
- **Dark & light themes**, responsive layout with a mobile tab bar, deploy with a single `docker compose up`.

---

## Screenshots

### Three-Panel Feed Reader
![Feed Reader](public/screenshots/feed-reader.png)

### Light Theme
![Feed Reader in the light theme](public/screenshots/feed-reader-light.png)

### AI Summary
![AI summary above an article](public/screenshots/ai-summary.png)

### Article Translation
![Choosing a translation language](public/screenshots/translate.png)

### AI-Powered Daily Briefing
![Daily Briefing](public/screenshots/daily-briefing.png)

### Overview
![Overview with feed and reading stats](public/screenshots/overview.png)

### Settings
![Daily briefing settings](public/screenshots/settings.png)

---

## Quick Start

### Prerequisites

- **Docker** and **Docker Compose** (v2+)
- 1 GB RAM minimum (2 GB recommended if using local AI)
- *(Optional)* Ollama for local AI summarization

### 1. Clone the repository

```bash
git clone https://github.com/Old-Guardian/rss-reader.git
cd rss-reader
```

### 2. Configure environment

```bash
cp .env.example .env
```

Edit `.env` and set the required secrets:

```bash
# Generate required secrets
openssl rand -base64 32   # → NEXTAUTH_SECRET
openssl rand -hex 24      # → CRON_SECRET
```

### 3. Start the application

```bash
docker compose up -d
```

That's it. Open [http://localhost:3000](http://localhost:3000) — on first launch, visit [http://localhost:3000/setup](http://localhost:3000/setup) to create your admin account.

---

## Configuration

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `POSTGRES_USER` | `feed2040` | PostgreSQL username |
| `POSTGRES_PASSWORD` | `feed2040` | PostgreSQL password |
| `POSTGRES_DB` | `feed2040` | Database name |
| `APP_PORT` | `3000` | Application port |
| `NEXTAUTH_URL` | `http://localhost:3000` | Full application URL |
| `NEXTAUTH_SECRET` | — | **Required.** Generate with `openssl rand -base64 32` |
| `REFRESH_INTERVAL_MINUTES` | `15` | How often feeds are refreshed |
| `CRON_SECRET` | — | **Required.** Generate with `openssl rand -hex 24` |
| `ENCRYPTION_SALT` | — | Optional. Custom salt for API key encryption. Set it before saving any keys — changing it later makes saved keys unreadable |
| `VAPID_SUBJECT` | `mailto:admin@feed2040.local` | Optional. Contact for browser push (`mailto:` or `https:`) |

### AI & Telegram

No environment variables needed: after signing in, set them up in the app under **Settings → AI provider** (providers, enabled models, task defaults, agents, preset commands, custom instructions and language) and **Settings → Notifications** (Telegram bot).

If the server sets `OPENAI_API_KEY` / `OPENAI_BASE_URL` or `ANTHROPIC_API_KEY`, it appears automatically as a read-only **Server default** provider whose models each user can enable. When `OPENAI_BASE_URL` points at a non-OpenAI endpoint, the server default OpenAI provider uses the OpenAI-compatible chat completions API instead of the Responses API. With Docker Compose, `docker-compose.yml` does not pass these variables to the `app` container automatically — add them under `app.environment` (putting them in `.env` alone has no effect).

> **Multi-user:** Each user manages their own providers, API keys, task defaults, conversations, and Telegram bot.

---

## AI Providers

`rss-reader` uses the Vercel AI SDK and supports **OpenAI** (Responses API), **Anthropic** (native), and any **OpenAI-compatible** endpoint. Set them up under **Settings → AI provider**:

1. Click **Add provider**, choose a type, enter a base URL (required for OpenAI-compatible endpoints) and an optional API key.
2. Open **Models** to pick from the provider's list or add a model ID manually. Context length, max output, reasoning support, and tool support are filled in from the models.dev catalog and can be overridden per model.
3. Under **Task defaults**, assign a model and reasoning effort (`Off` / `Low` / `Medium` / `High`, shown only when the model supports reasoning) for **Chat default**, **Summaries**, **Translation**, **Daily briefing**, and **Suggestions**.

| Provider | Type | Endpoint | Notes |
|----------|------|----------|-------|
| **OpenAI** | OpenAI | `https://api.openai.com/v1` | Uses Responses API |
| **Anthropic** | Anthropic | `https://api.anthropic.com` | Native Messages API |
| **Ollama** (local) | OpenAI compatible | `http://host.docker.internal:11434/v1` | Free, runs on your hardware; no API key needed |
| **OpenRouter, LiteLLM, other proxies** | OpenAI compatible | the proxy's `/v1` URL | Access many models through one key |

### Using Ollama (local AI)

1. Install [Ollama](https://ollama.ai) and pull a model: `ollama pull gemma3:12b`
2. In **Settings → AI provider**, add an **OpenAI compatible** provider with endpoint `http://host.docker.internal:11434/v1` (no API key required)
3. Open **Models**, enable `gemma3:12b` (set its context length manually if it isn't in the catalog), and press **Test**

> **Docker users:** `docker-compose.yml` maps `host.docker.internal` to the host gateway. Do not use `localhost` or a LAN IP — SSRF protection rejects them. If the container still cannot connect, make sure Ollama listens beyond `127.0.0.1` (`OLLAMA_HOST=0.0.0.0`) and restrict external access with a firewall.

---

## Telegram Integration

1. Create a bot with [@BotFather](https://t.me/BotFather) (`/newbot`) and copy its token
2. In **Settings → Notifications → Telegram**, paste the token and press **Create link code**
3. Send the shown `/start …` message to your bot — the account is now linked
4. Choose delivery times under **Settings → Daily briefing → Send to Telegram**
5. Optionally tick **Send a Telegram message too** on your alert rules

Bot commands: `/digest` (briefing now), `/status`, `/stop` (unlink), `/help`.

---

## Reader Apps (Fever API)

1. In **Settings → Reader apps**, set a Fever password (separate from your login password)
2. In your app, choose **Fever** as the service and enter the server URL shown there (`https://your-host/api/fever`), your username and the Fever password

---

## Keyboard Shortcuts

| Key | Action | Key | Action |
|-----|--------|-----|--------|
| `j` / `k` | Next / previous article | `r` | Refresh feeds |
| `o` | Open original | `Shift+A` | Mark all read in view |
| `b` | Bookmark | `n` / `p` | Next / previous page |
| `m` | Toggle read | `/` | Focus search |
| `s` | AI summary | `Esc` | Close article |
| `i` | Toggle AI assistant | `?` | Show shortcuts |
| `t` | Translate | | |

`⌘K` / `Ctrl+K` opens the command palette to jump to any page, category or feed.

---

## Architecture

```
┌────────────────────────────────────────────────┐
│                  Docker Compose                 │
├──────────┬──────────────┬──────────────────────┤
│PostgreSQL│    Redis     │    Next.js App       │
│(internal)│  (internal)  │      :3000           │
│          │              │                      │
│ Articles │  Cache       │  ┌─ App Router       │
│ Feeds    │  Rate limits │  ├─ API Routes       │
│ Users    │              │  ├─ Cron Worker      │
│ Digests  │  Locks       │  └─ Telegram Poller  │
└──────────┴──────────────┴──────────────────────┘
                                    │
                   ┌──────────┬─────┴────┬──────────────────┐
                   ▼          ▼          ▼                  ▼
                Ollama     OpenAI    Anthropic    OpenAI-compatible
                (local)    (cloud)    (cloud)     proxy (LiteLLM, …)
```

### Tech Stack

- **Framework:** Next.js 16 (App Router, React 19)
- **Database:** PostgreSQL 16 + Prisma ORM
- **Cache:** Redis 7
- **UI:** shadcn/ui (Base UI), Tailwind CSS 4, Inter, Lucide icons
- **Auth:** Auth.js / NextAuth v5 (credentials, JWT sessions)
- **AI:** Vercel AI SDK 7 (OpenAI, Anthropic, and OpenAI-compatible providers) with models.dev capability metadata
- **Notifications:** Telegraf (Telegram Bot API), Web Push

---

## Development

### Local Setup (without Docker)

You need Node.js 26, PostgreSQL 16 with the `pgvector` extension available (the `pgvector/pgvector:pg16` image works) and Redis 7. Put `DATABASE_URL`, `REDIS_URL`, `NEXTAUTH_SECRET` and `CRON_SECRET` in `.env`, then:

```bash
npm install
npx prisma generate
node --env-file=.env scripts/migrate.js   # apply database migrations
npm run dev
```

> `npm run dev` does not start the background workers. To test scheduled refreshes or Telegram polling locally, run `node --env-file=.env scripts/cron-refresh.js` or `node --env-file=.env scripts/telegram-poll.js` in separate terminals.

### Available Commands

| Command | Description |
|---------|-------------|
| `npm run dev` | Start development server with hot reload |
| `npm run build` | Create production build |
| `npm run start` | Start production server |
| `npm run lint` | Run ESLint |

### Project Structure

```
src/
├── app/
│   ├── (auth)/          # Login, register, setup pages
│   ├── (dashboard)/     # Main app pages
│   │   ├── feeds/       # Three-panel RSS reader
│   │   ├── briefing/    # Daily briefing with history
│   │   ├── bookmarks/   # Library: bookmarks and saved links
│   │   ├── categories/  # Category management
│   │   ├── dashboard/   # Overview and stats
│   │   ├── search/      # Full-text search
│   │   └── settings/    # Settings sections
│   └── api/             # API routes
├── components/
│   ├── assistant/       # Global AI assistant sidebar, chat, history
│   ├── feed/            # Article list, reading panel, briefing view
│   ├── layout/          # Sidebar, command palette, header
│   ├── settings/        # Settings sections
│   └── ui/              # shadcn/ui components
├── lib/
│   ├── ai/              # Provider registry, effort mapping, catalog, conversations, tools, agents, preset commands, summaries, briefings
│   ├── rss/             # Fetching, parsing, alerts
│   ├── telegram/        # Bot, digest builder
│   ├── hooks/           # Custom React hooks
│   └── library-actions.ts # Shared write actions for routes and assistant tools
└── types/               # TypeScript definitions
```

---

## Admin Tools

### Reset Password

```bash
docker compose exec app node scripts/reset-password.js <username> <new-password>
```

---

## Updating

```bash
git pull
docker compose build --no-cache app
docker compose up -d app
```

Database migrations run automatically on container start.

---

## System Requirements

| Component | Minimum | Recommended |
|-----------|---------|-------------|
| **RAM** | 1 GB | 2 GB (4 GB with Ollama) |
| **CPU** | 1 core | 2+ cores |
| **Disk** | 1 GB | 10 GB+ (depends on feed count) |
| **Docker** | 20.10+ | Latest |
| **Docker Compose** | v2.0+ | Latest |

---

## Contributing

Contributions are welcome. Please open an issue first to discuss what you'd like to change.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

---

## Acknowledgements

This project is based on and derived from **[Feed2040](https://github.com/0xhav0c/Feed2040)** (MIT License). Thanks to the original author and contributors for the foundation.

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE) for details.

---

<p align="center">
  Built with ☕ and RSS feeds.
</p>
