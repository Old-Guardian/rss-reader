# rss-reader

<p align="center">
  <img src="https://img.shields.io/badge/Next.js-16-black?style=for-the-badge&logo=next.js" />
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=for-the-badge&logo=react&logoColor=black" />
  <img src="https://img.shields.io/badge/TypeScript-5-3178C6?style=for-the-badge&logo=typescript&logoColor=white" />
  <img src="https://img.shields.io/badge/Tailwind_CSS-4-06B6D4?style=for-the-badge&logo=tailwindcss&logoColor=white" />
  <img src="https://img.shields.io/badge/Prisma-7-2D3748?style=for-the-badge&logo=prisma&logoColor=white" />
  <img src="https://img.shields.io/badge/PostgreSQL-16-336791?style=for-the-badge&logo=postgresql&logoColor=white" />
  <img src="https://img.shields.io/badge/Redis-7-DC382D?style=for-the-badge&logo=redis&logoColor=white" />
  <img src="https://img.shields.io/badge/Node.js-26-5FA04E?style=for-the-badge&logo=nodedotjs&logoColor=white" />
  <img src="https://img.shields.io/badge/Docker-Ready-2496ED?style=for-the-badge&logo=docker&logoColor=white" />
  <img src="https://img.shields.io/badge/License-MIT-green?style=for-the-badge" />
</p>

![Feed Reader](public/screenshots/front-picture.jpeg)

<p align="center">
  <a href="README.md">中文</a> | <strong>English</strong>
</p>

**A self-hosted, AI-powered RSS reader with daily briefings, translation, Telegram delivery and a fast three-panel interface.**

Built on [Feed2040](https://github.com/0xhav0c/Feed2040), `rss-reader` collects your feeds, summarizes and ranks articles with OpenAI, Anthropic, or any OpenAI-compatible model, writes daily briefings, includes a tool-using multi-turn reading assistant, and sends alerts and briefings to Telegram or your browser — all on your own server.

> Detailed documentation (configuration & usage, installation & deployment, system architecture, roadmap): [Wiki](https://github.com/Old-Guardian/rss-reader/wiki/Home-EN)

## Why rss-reader?

Among self-hosted AI RSS readers, `rss-reader` focuses on a **deep AI agent workflow, proactive delivery, knowledge capture, and true multi-user isolation**:

- **Production-grade reading assistant with fail-closed approvals** — goes far beyond a basic chat box: multi-turn streaming conversations that keep generating after you close the tab, custom agents (per-agent prompt, model, reasoning effort, tool allow list, and starter prompts), `/` preset commands, `@` article snapshots, and context compaction. Every library write action requires a server-rendered approval card, fails closed by default, and deliberately omits delete tools.
- **Fine-grained multi-model control & ChatGPT plan integration** — connect OpenAI, Anthropic, any OpenAI-compatible API (Ollama, OpenRouter, LiteLLM, etc.), or a **ChatGPT subscription** on single-user instances (direct OAuth with explicit scheduled-briefing consent and graceful usage-limit handling). Assign distinct models, reasoning effort levels, and additional instructions per task (chat, summary, translation, briefing, suggestions) with `models.dev` capability metadata autofilled.
- **Complete loop from proactive delivery to notes & native apps** — Telegram bot connects over long polling (no public URL or reverse proxy required) alongside timezone-aware multi-slot daily briefings, saved-search alerts, and browser web push. Capture highlights and notes while reading and export them as Obsidian-friendly Markdown, or sync to Reeder, Fluent Reader, and other native apps via the built-in **Fever API server**.
- **Built-in multi-user isolation & MIT license** — feeds, read state, tags, highlights, AI credentials, custom agents, and Telegram bots are isolated per user from the schema up, making it suitable for individuals, families, or small teams. Licensed under the permissive **MIT License** for frictionless self-hosting and customization.

## Features

**AI assistant & workflow**
- **Global reading assistant** — multi-turn, streaming conversations that keep generating even if you close the tab, with `@` article snapshots, `/` preset commands, context compaction, and message editing/regeneration.
- **Tool calls & approvals** — built-in library search/read tools and restricted web fetching; write actions (tag, bookmark, mark read/unread, subscribe feed, create notification-only alert rules) require approval cards, with no delete tools.
- **Custom agents & instructions** — configure per-agent prompts, default models, reasoning effort, tool allow lists, and starter prompts, alongside global custom instructions.

**AI content & models**
- **Daily briefings** — scheduled at one or more times in your timezone from the last 12 or 24 hours of articles, importance-ranked and optionally scoped to selected categories, with web reading and Telegram delivery.
- **Summaries, translation & suggestions** — generate article summaries, translate into 12 languages (falling back to your AI model when free translation is unavailable), and get category suggestions plus one-click tag suggestions.
- **Flexible models & plan support** — connect OpenAI, Anthropic, any OpenAI-compatible API (Ollama, OpenRouter, LiteLLM, etc.), or a ChatGPT subscription on single-user instances; configure model, reasoning effort, and additional instructions per task, with models.dev metadata autofilled.

**Delivery, highlights & multi-user**
- **Telegram bot** — connects via long polling with no public URL required; delivers alerts and scheduled briefings, plus on-demand `/digest`.
- **Alert rules & web push** — keyword rules that notify or automatically mark as read, bookmark, or tag matching articles (saved searches also support Telegram alerts), alongside desktop and mobile browser push notifications.
- **Highlights** — highlight passages and add notes while reading, and export them as Obsidian-friendly Markdown.
- **Multi-user & reader app sync** — isolated feeds, AI keys, and Telegram bots per user, plus Fever API sync for Reeder, Fluent Reader, and other clients.

## Screenshots

### Dark Theme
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

## Documentation

Environment variables, AI providers (including Ollama), Telegram integration, Fever API reader apps, keyboard shortcuts, architecture overview, local development, and admin tools (such as password resets) have moved to the project Wiki:

- [Configuration & Usage](https://github.com/Old-Guardian/rss-reader/wiki/Configuration-and-Usage) — AI providers, Telegram bot, Fever API, and keyboard shortcuts
- [Installation & Deployment](https://github.com/Old-Guardian/rss-reader/wiki/Installation-and-Deployment) — environment variables, Docker deployment, local development, password resets, and troubleshooting
- [System Architecture](https://github.com/Old-Guardian/rss-reader/wiki/System-Architecture) — architecture overview, tech stack, project structure, and data model
- [Roadmap](https://github.com/Old-Guardian/rss-reader/wiki/Roadmap) — near-term, mid-term, and long-term iteration plans

## Updating

```bash
git pull
docker compose build --no-cache app
docker compose up -d app
```

Database migrations run automatically on container start.

## System Requirements

| Component | Minimum | Recommended |
|-----------|---------|-------------|
| **RAM** | 1 GB | 2 GB (4 GB with Ollama) |
| **CPU** | 1 core | 2+ cores |
| **Disk** | 1 GB | 10 GB+ (depends on feed count) |
| **Docker** | 20.10+ | Latest |
| **Docker Compose** | v2.0+ | Latest |

## Contributing

Contributions are welcome. Please open an issue first to discuss what you'd like to change.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## Acknowledgements

This project is based on and derived from **[Feed2040](https://github.com/0xhav0c/Feed2040)** (MIT License). Thanks to the original author and contributors for the foundation.

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE) for details.

<p align="center">
  Built with ☕ and RSS feeds.<br>
  (From the original author)
</p>
