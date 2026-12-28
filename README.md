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
  <strong>中文</strong> | <a href="README_EN.md">English</a>
</p>

**一个自部署的 AI RSS 阅读器，支持每日简报、翻译、Telegram 推送与流畅的三栏阅读界面。**

`rss-reader` 基于 [Feed2040](https://github.com/0xhav0c/Feed2040) 二次开发，可定时抓取订阅源，接入 OpenAI、Anthropic 或任意 OpenAI 兼容模型生成摘要与每日简报，内置支持工具调用的多轮阅读助手，并将提醒和简报推送到 Telegram 或浏览器——全部运行在你自己的服务器上。

> 详细文档（配置与使用、安装部署、系统架构、更新路线图）：[Wiki](https://github.com/Old-Guardian/rss-reader/wiki)

## 核心优势

在众多自托管 AI RSS 阅读器中，`rss-reader` 聚焦于 **“深度 AI Agent 工作流 + 主动触达 + 知识沉淀 + 多用户隔离”**：

- **工程化内置阅读助手与安全审批门禁** — 不只是简单的问答框：支持多轮流式对话（关闭标签页后仍在后台续生成）、自定义 Agent（独立提示词、默认模型、推理强度、工具白名单、起始提示）、`/` 预设命令、`@` 文章快照与上下文压缩；库内写操作须经服务端预览审批卡片确认，默认 fail-closed 且不提供删除工具。
- **精细化多模型治理与 ChatGPT 订阅直连** — 支持 OpenAI、Anthropic、任意 OpenAI 兼容接口（Ollama、OpenRouter、LiteLLM 等）以及单用户实例下的 **ChatGPT 订阅套餐**（OAuth 直连，带定时简报授权与用量限额降级）；可按聊天、摘要、翻译、简报、建议五个任务分别指定模型、推理强度与附加指令，并自动同步 `models.dev` 元数据。
- **“主动推送 + 批注沉淀 + 原生同步”完整闭环** — Telegram 机器人采用 Long Polling（无需公网域名或反向代理），配合多时段时区感知每日简报、保存搜索提醒与浏览器 Web Push，把重要信息主动送到手边；阅读时可高亮批注并导出为适配 Obsidian 的 Markdown；内置 **Fever API 服务端**，无缝同步至 Reeder、Fluent Reader 等原生客户端。
- **真正的多用户隔离与 MIT 协议** — 从底层数据模型起即按用户完全隔离订阅源、阅读状态、高亮标签、AI 密钥、自定义 Agent 与 Telegram 机器人，适合个人或小团队共用实例；采用宽松的 **MIT License** 开源，便于自托管与二次开发。

## 功能特性

**AI 助手与工作流**
- **全局阅读助手** — 多轮流式对话，关闭标签页后仍在后台继续生成；支持 `@` 附带文章快照、`/` 插入预设命令、上下文压缩及消息编辑与重新生成。
- **工具调用与审批** — 内置库内检索/阅读工具与受限网页抓取；写入操作（打标签、收藏、标记已读/未读、订阅源、创建仅通知提醒规则）须经审批卡片确认，不提供删除工具。
- **自定义 Agent 与指令** — 可配置独立提示词、默认模型、推理强度、工具白名单与起始提示，并支持全局自定义指令。

**AI 内容与多模型**
- **每日简报** — 按时区设定多个时间点，基于最近 12 / 24 小时文章按重要度排序生成（可限定分类），支持网页阅读与 Telegram 推送。
- **摘要、翻译与智能建议** — 生成文章摘要，支持 12 种语言翻译（免费翻译不可用时自动回退至 AI 模型），并提供分类推荐与一键标签建议。
- **多模型与套餐接入** — 支持 OpenAI、Anthropic、OpenAI 兼容 API（Ollama、OpenRouter、LiteLLM 等）及 ChatGPT 订阅；可按任务独立配置模型、推理强度与附加指令，并自动匹配 models.dev 元数据。

**推送、批注与多用户**
- **Telegram 机器人** — 通过 Long Polling 连接，无需公网地址；支持提醒推送、定时简报及 `/digest` 即时生成。
- **提醒规则与 Web Push** — 按关键词触发通知，或自动标记已读、收藏、打标签（保存搜索也支持 Telegram 提醒），并提供桌面与移动端浏览器推送。
- **高亮批注** — 阅读时高亮片段并添加笔记，支持导出为适合 Obsidian 的 Markdown。
- **多用户与第三方同步** — 每位用户独立隔离订阅源、AI 密钥与 Telegram 机器人；支持通过 Fever API 同步至 Reeder、Fluent Reader 等客户端。

## 界面截图

### 深色主题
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

## 更多文档

环境变量、AI 提供商（含 Ollama）、Telegram 集成、Fever API 第三方阅读器、快捷键、架构概览、本地开发及管理工具（如重置密码）已移至项目 Wiki：

- [配置与使用](https://github.com/Old-Guardian/rss-reader/wiki/%E9%85%8D%E7%BD%AE%E4%B8%8E%E4%BD%BF%E7%94%A8) — AI 提供商、Telegram 机器人、Fever API、快捷键
- [安装部署](https://github.com/Old-Guardian/rss-reader/wiki/%E5%AE%89%E8%A3%85%E9%83%A8%E7%BD%B2) — 环境变量、Docker 部署、本地开发、重置密码与故障排查
- [系统架构](https://github.com/Old-Guardian/rss-reader/wiki/%E7%B3%BB%E7%BB%9F%E6%9E%B6%E6%9E%84) — 架构概览、技术栈、目录结构与数据模型
- [更新路线图](https://github.com/Old-Guardian/rss-reader/wiki/%E6%9B%B4%E6%96%B0%E8%B7%AF%E7%BA%BF%E5%9B%BE) — 近期、中期与远期迭代规划

## 更新升级

```bash
git pull
docker compose build --no-cache app
docker compose up -d app
```

容器启动时会自动执行数据库迁移。

## 系统要求

| 组件 | 最低配置 | 推荐配置 |
|------|----------|----------|
| **内存** | 1 GB | 2 GB（搭配 Ollama 建议 4 GB） |
| **CPU** | 1 核 | 2 核及以上 |
| **磁盘** | 1 GB | 10 GB+（取决于订阅源数量） |
| **Docker** | 20.10+ | 最新版 |
| **Docker Compose** | v2.0+ | 最新版 |

## 参与贡献

欢迎提交 Issue 和 Pull Request。在开始改动前，建议先开 Issue 讨论你的想法。

1. Fork 本仓库
2. 创建功能分支（`git checkout -b feature/amazing-feature`）
3. 提交更改（`git commit -m 'Add amazing feature'`）
4. 推送分支（`git push origin feature/amazing-feature`）
5. 发起 Pull Request

## 致谢

本项目基于并衍生自 **[Feed2040](https://github.com/0xhav0c/Feed2040)**（MIT License），感谢原作者及所有贡献者。

## 许可证

本项目基于 MIT License 开源，详情见 [LICENSE](LICENSE)。

<p align="center">
  Built with ☕ and RSS feeds.<br>
  (From the original author)
</p>
