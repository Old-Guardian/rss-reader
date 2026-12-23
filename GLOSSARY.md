# Feed2040

A self-hosted, multi-user RSS reader. Each user has a private library of feeds and articles, and an AI assistant that reads and works on that library.

## Library

**Article**:
One item from a feed (or one saved link), with its content and the user's state on it (read, bookmarked, tagged, highlighted).
_Avoid_: Post, entry, item, file

**Library**:
Everything one user can read: their feeds, articles, categories, tags, highlights and saved links.
_Avoid_: Workspace, corpus

## AI

**Provider**:
An AI service a user has connected with an endpoint and credentials, such as OpenAI, Anthropic or an OpenAI-compatible server. A user can connect several.
_Avoid_: Endpoint, backend, key

**Model**:
One model that a provider offers and the user has enabled, along with what it can do (context length, reasoning, tools) and its default reasoning effort.
_Avoid_: Engine

**Task**:
A built-in AI feature that runs without a conversation: summary, translation, briefing, tag and category suggestions. Each task has a default model.
_Avoid_: Job, slot

**Conversation**:
A persisted, multi-turn exchange between the user and the assistant. It exists on its own, not inside an article, and can draw on several articles.
_Avoid_: Thread, chat, session, ask

**Context item**:
An article attached to a conversation so the assistant can read it. It belongs to the user message it was sent with. Opening a conversation from an article attaches that article.
_Avoid_: Attachment, file, mention, reference

**Compaction**:
Replacing the older part of a conversation with a summary in what the assistant is sent, so the conversation fits the model's context length. The user still sees every original message, and context items are not compacted.
_Avoid_: Truncation, trimming, summary (that is a task)

**Agent**:
A named configuration a conversation runs as: its own instructions, default model and reasoning effort, and the tools it may use. The built-in one is the Reading assistant; users can create their own.
_Avoid_: Bot, persona, assistant profile

**Action**:
A tool call that changes the library, such as tagging, bookmarking or subscribing. An action runs only after the user approves it.
_Avoid_: Write tool, command, operation

**Preset command**:
A named, reusable prompt the user picks with `/` and can edit before sending.
_Avoid_: Slash command, prompt template, shortcut
