<p align="center">
  <img src="https://img.shields.io/badge/Next.js-16-black?style=for-the-badge&logo=next.js" />
  <img src="https://img.shields.io/badge/TypeScript-5-blue?style=for-the-badge&logo=typescript" />
  <img src="https://img.shields.io/badge/PostgreSQL-16-336791?style=for-the-badge&logo=postgresql&logoColor=white" />
  <img src="https://img.shields.io/badge/Docker-Ready-2496ED?style=for-the-badge&logo=docker&logoColor=white" />
  <img src="https://img.shields.io/badge/License-MIT-green?style=for-the-badge" />
</p>

# rss-reader

<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

**一个自部署的 AI RSS 阅读器，支持每日简报、翻译、Telegram 推送与流畅的三栏阅读界面。**

`rss-reader` 基于 [Feed2040](https://github.com/0xhav0c/Feed2040) 二次开发，可定时抓取订阅源，接入 OpenAI、Anthropic 或任意 OpenAI 兼容模型生成摘要与每日简报，内置支持工具调用的多轮阅读助手，并将提醒和简报推送到 Telegram 或浏览器——全部运行在你自己的服务器上。

> 详细中文文档（安装部署、系统架构）：[Wiki](https://github.com/Old-Guardian/rss-reader/wiki)

---

## 功能特性

**阅读体验**
- **三栏阅读器** — 侧边栏、文章列表与宽屏阅读面板，支持阅读模式、字体大小调节与朗读。
- **全文抓取** — 为只输出摘要的订阅源抓取原文正文（按订阅源独立开启）。
- **文章翻译** — 支持翻译为 12 种语言；优先使用 Google 翻译，不可用时自动回退到你的 AI 模型。
- **高亮批注** — 阅读时高亮片段，并可导出为适合 Obsidian 的 Markdown。
- **收藏库** — 包含收藏文章与「稍后读」链接：支持保存任意网页，并提供 Bookmarklet。
- **整理与查找** — 支持嵌套分类（颜色与图标）、标签、保存的搜索、未读 / 今日筛选以及相关文章推荐。
- **分享导出** — 复制或下载为 Markdown / 纯文本，或调用系统分享菜单。
- **键盘优先** — 提供 `⌘K` / `Ctrl+K` 命令面板与单键快捷键。

**AI 能力**（OpenAI、Anthropic 或任意 OpenAI 兼容 API：Ollama、OpenRouter、LiteLLM 等）
- **全局助手侧边栏** — 多轮流式对话（快捷键 `i` 或工具栏按钮；移动端为全屏抽屉），刷新不丢失，关闭标签页后仍在后台继续生成。
- **助手工具与审批边界** — 内置只读库内工具（搜索/阅读文章、列出订阅源/分类/标签/高亮）、受限 `fetch_url`（仅对精确匹配的已知 URL 免确认），以及写入操作工具（打标签、收藏、标记已读/未读、订阅源、创建仅通知提醒规则），均需用户通过审批卡片明确确认；不提供删除类工具。
- **自定义 Agent 与指令** — 可创建带独立提示词、默认模型/推理强度、工具白名单与起始提示的自定义 Agent，并支持全局对话自定义指令。
- **上下文管理** — 每条消息最多通过 `@` 附带 10 篇文章快照，实时展示上下文用量条，支持自动/手动压缩旧对话以及编辑与重新生成消息。
- **预设命令** — 在助手输入框中输入 `/` 选用可复用提示词，插入后可编辑再发送，并可在设置中自行管理；Agent 也可在空白页提供起始提示。
- **摘要与翻译回退** — 生成文章摘要，并在免费翻译不可用时作为翻译回退。
- **每日简报** — 按计划生成重要度排序的每日简报，可限定只包含指定分类。
- **智能建议** — 为文章和订阅源推荐标签与分类。
- **按任务配置模型与推理强度** — 支持接入多个提供商、启用多个模型（自动从 models.dev 填充能力元数据，可手动覆盖），按任务设置默认模型与推理强度，并为摘要、翻译、每日简报与建议配置可选的附加指令。

**提醒与推送**
- **提醒规则** — 按关键词触发通知，也可自动标记已读、收藏或打标签。
- **浏览器推送** — 支持桌面与移动端 Web Push（可安装为 PWA）。
- **Telegram 机器人** — 支持提醒推送、定时简报以及按需执行 `/digest`。

**数据与多用户**
- **导入导出** — 支持 OPML 导入导出、JSON 备份与高亮 Markdown 导出。
- **第三方阅读器** — 通过 Fever API 同步至 Reeder、Readrops、Fluent Reader、Read You 等客户端。
- **运维管理** — 订阅源健康状态与退避重试、文章自动保留清理、阅读统计概览。
- **多用户支持** — 每位用户拥有独立的订阅源、AI 提供商/密钥和 Telegram 机器人；管理员可管理账号与注册开关。
- **深浅主题** — 响应式布局配移动端底部标签栏，一条 `docker compose up` 即可部署。

---

## 界面截图

### 三栏订阅源阅读器
![Feed Reader](public/screenshots/feed-reader.png)

### 浅色主题
![Feed Reader in the light theme](public/screenshots/feed-reader-light.png)

### AI 摘要
![AI summary above an article](public/screenshots/ai-summary.png)

### 文章翻译
![Choosing a translation language](public/screenshots/translate.png)

### AI 每日简报
![Daily Briefing](public/screenshots/daily-briefing.png)

### 概览
![Overview with feed and reading stats](public/screenshots/overview.png)

### 设置
![Daily briefing settings](public/screenshots/settings.png)

---

## 快速开始

### 环境要求

- **Docker** 与 **Docker Compose**（v2+）
- 至少 1 GB 内存（搭配本地 AI 建议 2 GB 以上）
- *（可选）* Ollama，用于本地 AI 摘要与简报

### 1. 克隆仓库

```bash
git clone https://github.com/Old-Guardian/rss-reader.git
cd rss-reader
```

### 2. 配置环境变量

```bash
cp .env.example .env
```

编辑 `.env` 并填入必填密钥：

```bash
# 生成必填密钥
openssl rand -base64 32   # → NEXTAUTH_SECRET
openssl rand -hex 24      # → CRON_SECRET
```

### 3. 启动应用

```bash
docker compose up -d
```

启动完成后打开 [http://localhost:3000](http://localhost:3000)——首次使用时请访问 [http://localhost:3000/setup](http://localhost:3000/setup) 创建管理员账号。

---

## 配置说明

### 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `POSTGRES_USER` | `feed2040` | PostgreSQL 用户名 |
| `POSTGRES_PASSWORD` | `feed2040` | PostgreSQL 密码 |
| `POSTGRES_DB` | `feed2040` | 数据库名 |
| `APP_PORT` | `3000` | 应用映射端口 |
| `NEXTAUTH_URL` | `http://localhost:3000` | 应用的完整外部访问地址 |
| `NEXTAUTH_SECRET` | — | **必填。** 使用 `openssl rand -base64 32` 生成 |
| `REFRESH_INTERVAL_MINUTES` | `15` | 订阅源自动刷新间隔（分钟） |
| `CRON_SECRET` | — | **必填。** 使用 `openssl rand -hex 24` 生成 |
| `ENCRYPTION_SALT` | — | 可选。API Key 加密自定义盐值；**必须在保存任何密钥前设置**，之后修改会导致已保存密钥无法解密 |
| `VAPID_SUBJECT` | `mailto:admin@feed2040.local` | 可选。Web Push 联系人信息（`mailto:` 或 `https:` 开头） |

### AI 与 Telegram

无需配置环境变量：登录后直接在应用内的 **Settings → AI provider**（提供商、启用模型、任务默认、Agent、预设命令、自定义指令和语言）以及 **Settings → Notifications**（Telegram 机器人）中设置即可。

如果服务器设置了 `OPENAI_API_KEY` / `OPENAI_BASE_URL` 或 `ANTHROPIC_API_KEY`，它们会自动显示为只读的 **Server default** 提供商，每位用户都可以启用其中的模型。当 `OPENAI_BASE_URL` 指向非 OpenAI 地址时，服务器默认的 OpenAI 提供商会改用 OpenAI 兼容的 chat completions 接口，而不是 Responses API。使用 Docker Compose 时，`docker-compose.yml` 不会自动把这些变量传给 `app` 容器，必须手动添加到 `app.environment` 中（只写在 `.env` 里不会生效）。

> **多用户说明**：每位用户独立管理自己的提供商、API Key、任务默认模型、对话记录和 Telegram 机器人。

---

## AI 提供商

`rss-reader` 使用 Vercel AI SDK，支持 **OpenAI**（Responses API）、**Anthropic**（原生接口）以及任意 **OpenAI 兼容**接口。在 **Settings → AI provider** 中配置：

1. 点击 **Add provider**，选择类型，填写接口地址（OpenAI 兼容接口必填）和可选的 API Key。
2. 打开 **Models** 从提供商列表勾选或手动添加模型 ID。上下文长度、最大输出、推理与工具支持会自动从 models.dev 目录填充，并可按模型手动覆盖。
3. 在 **Task defaults** 中为 **Chat default**、**Summaries**、**Translation**、**Daily briefing** 和 **Suggestions** 指定模型和推理强度（`Off` / `Low` / `Medium` / `High`，仅当模型支持推理时显示）。

| 提供商 | 类型 | 接口地址 | 备注 |
|--------|------|----------|------|
| **OpenAI** | OpenAI | `https://api.openai.com/v1` | 使用 Responses API |
| **Anthropic** | Anthropic | `https://api.anthropic.com` | 原生 Messages API |
| **Ollama**（本地） | OpenAI compatible | `http://host.docker.internal:11434/v1` | 免费、本地运行；无需 API Key |
| **OpenRouter、LiteLLM 等代理** | OpenAI compatible | 代理服务的 `/v1` 地址 | 一个 Key 访问多个模型 |

### 使用 Ollama（本地 AI）

1. 安装 [Ollama](https://ollama.ai) 并拉取模型：`ollama pull gemma3:12b`
2. 在 **Settings → AI provider** 中新增 **OpenAI compatible** 提供商，接口地址填写 `http://host.docker.internal:11434/v1`（无需 API Key）
3. 打开 **Models**，启用 `gemma3:12b`（若目录中没有，请手动填写上下文长度），然后点击 **Test**

> **Docker 用户提示**：`docker-compose.yml` 已将 `host.docker.internal` 映射到宿主机网关。不要填写 `localhost` 或局域网 IP，SSRF 防护会拒绝这些地址。如果容器仍无法连接，请确保 Ollama 监听范围不只限于 `127.0.0.1`（设置 `OLLAMA_HOST=0.0.0.0`），并用防火墙限制外部访问。

---

## Telegram 集成

1. 通过 [@BotFather](https://t.me/BotFather)（`/newbot`）创建机器人并复制 Token
2. 在 **Settings → Notifications → Telegram** 粘贴 Token，点击 **Create link code**
3. 向你的机器人发送页面显示的 `/start …` 消息即可完成绑定
4. 在 **Settings → Daily briefing → Send to Telegram** 中选择推送时间
5. 可按需在提醒规则中勾选 **Send a Telegram message too**

机器人命令：`/digest`（立即生成简报）、`/status`、`/stop`（解除绑定）、`/help`。

---

## 第三方阅读器（Fever API）

1. 在 **Settings → Reader apps** 中设置 Fever 密码（与登录密码独立）
2. 在阅读器客户端中选择 **Fever** 服务，填入页面显示的服务器地址（`https://your-host/api/fever`）、用户名和 Fever 密码

---

## 快捷键

| 按键 | 功能 | 按键 | 功能 |
|------|------|------|------|
| `j` / `k` | 下一篇 / 上一篇 | `r` | 刷新订阅源 |
| `o` | 打开原文 | `Shift+A` | 当前视图全部标为已读 |
| `b` | 收藏 / 取消收藏 | `n` / `p` | 下一页 / 上一页 |
| `m` | 切换已读状态 | `/` | 聚焦搜索框 |
| `s` | AI 摘要 | `Esc` | 关闭文章 |
| `i` | 切换 AI 助手 | `?` | 显示快捷键 |
| `t` | 翻译 | | |

按 `⌘K` / `Ctrl+K` 打开命令面板，可快速跳转到任意页面、分类或订阅源。

---

## 架构概览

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

### 技术栈

- **框架**：Next.js 16（App Router、React 19）
- **数据库**：PostgreSQL 16 + Prisma ORM
- **缓存**：Redis 7
- **界面**：shadcn/ui（Base UI）、Tailwind CSS 4、Inter、Lucide 图标
- **认证**：Auth.js / NextAuth v5（Credentials、JWT 会话）
- **AI**：Vercel AI SDK 7（OpenAI、Anthropic 与 OpenAI 兼容提供商）+ models.dev 能力元数据
- **通知**：Telegraf（Telegram Bot API）、Web Push

---

## 本地开发

### 不使用 Docker 的本地搭建

需要 Node.js 26、可用 `pgvector` 扩展的 PostgreSQL 16（可使用 `pgvector/pgvector:pg16` 镜像）以及 Redis 7。在 `.env` 中填入 `DATABASE_URL`、`REDIS_URL`、`NEXTAUTH_SECRET` 和 `CRON_SECRET` 后执行：

```bash
npm install
npx prisma generate
node --env-file=.env scripts/migrate.js   # 执行数据库迁移
npm run dev
```

> `npm run dev` 不会启动后台进程。如需在本地调试定时刷新或 Telegram 轮询，请另开终端分别运行 `node --env-file=.env scripts/cron-refresh.js` 或 `node --env-file=.env scripts/telegram-poll.js`。

### 常用命令

| 命令 | 说明 |
|------|------|
| `npm run dev` | 启动带热重载的开发服务器 |
| `npm run build` | 构建生产版本 |
| `npm run start` | 启动生产服务器 |
| `npm run lint` | 运行 ESLint |

### 目录结构

```
src/
├── app/
│   ├── (auth)/          # 登录、注册、首次初始化页面
│   ├── (dashboard)/     # 主应用页面
│   │   ├── feeds/       # 三栏 RSS 阅读器
│   │   ├── briefing/    # 每日简报与历史
│   │   ├── bookmarks/   # 收藏库与稍后读链接
│   │   ├── categories/  # 分类管理
│   │   ├── dashboard/   # 概览与统计
│   │   ├── search/      # 全文搜索
│   │   └── settings/    # 设置各分区
│   └── api/             # 后端 API 路由
├── components/
│   ├── assistant/       # 全局 AI 助手侧边栏、对话与历史
│   ├── feed/            # 文章列表、阅读面板与简报视图
│   ├── layout/          # 侧边栏、命令面板与页头
│   ├── settings/        # 设置各分区组件
│   └── ui/              # shadcn/ui 基础组件
├── lib/
│   ├── ai/              # 提供商注册表、推理强度映射、模型目录、对话、工具、Agent、预设命令、摘要、简报
│   ├── rss/             # 抓取、解析与提醒规则
│   ├── telegram/        # 机器人与简报构建
│   ├── hooks/           # 自定义 React Hooks
│   └── library-actions.ts # 路由与助手工具共用的写入操作
└── types/               # TypeScript 类型定义
```

---

## 管理工具

### 重置密码

```bash
docker compose exec app node scripts/reset-password.js <用户名> <新密码>
```

---

## 更新升级

```bash
git pull
docker compose build --no-cache app
docker compose up -d app
```

容器启动时会自动执行数据库迁移。

---

## 系统要求

| 组件 | 最低配置 | 推荐配置 |
|------|----------|----------|
| **内存** | 1 GB | 2 GB（搭配 Ollama 建议 4 GB） |
| **CPU** | 1 核 | 2 核及以上 |
| **磁盘** | 1 GB | 10 GB+（取决于订阅源数量） |
| **Docker** | 20.10+ | 最新版 |
| **Docker Compose** | v2.0+ | 最新版 |

---

## 参与贡献

欢迎提交 Issue 和 Pull Request。在开始改动前，建议先开 Issue 讨论你的想法。

1. Fork 本仓库
2. 创建功能分支（`git checkout -b feature/amazing-feature`）
3. 提交更改（`git commit -m 'Add amazing feature'`）
4. 推送分支（`git push origin feature/amazing-feature`）
5. 发起 Pull Request

---

## 致谢

本项目基于并衍生自 **[Feed2040](https://github.com/0xhav0c/Feed2040)**（MIT License）。感谢原作者及所有贡献者打下的基础。

## 许可证

本项目基于 MIT License 开源，详情见 [LICENSE](LICENSE)。

---

<p align="center">
  Built with ☕ and RSS feeds.
</p>
