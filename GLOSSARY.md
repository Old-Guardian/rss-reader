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

**Plan connection**:
A user's authorization for the app to use the allowance of their own AI plan, such as ChatGPT Plus. It serves as a provider's credentials in place of an API key.
_Avoid_: Subscription (a user subscribes to feeds), login, account link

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
An article attached to a conversation so the assistant can read it. It belongs to the user message it was sent with. Opening a conversation from an article attaches that article. An article the assistant finds and reads with a tool is part of its reply, not a context item.
_Avoid_: Attachment, file, mention, reference

**Compaction**:
Replacing the older part of a conversation with a summary in what the assistant is sent, so the conversation fits the model's context length. The user still sees every original message, and context items are not compacted.
_Avoid_: Truncation, trimming, summary (that is a task)

**Agent**:
A named configuration a conversation runs as: its own instructions, default model and reasoning effort, and the tools it may use. The built-in one is the Reading assistant; users can create their own. It is chosen when a conversation starts and does not change afterwards. If an agent is deleted, its conversations continue with the Reading assistant.
_Avoid_: Bot, persona, assistant profile

**Action**:
A tool call that changes the library, such as tagging, bookmarking, subscribing to a feed or creating a notification-only alert rule. An action runs only after the user approves it (article-state actions may be allowed for the rest of a conversation). Reversible changes to an article's state (removing a tag, unbookmarking, marking unread) are actions; nothing an action does deletes articles, feeds, tags, highlights or rules.
_Avoid_: Write tool, command, operation

**Approval**:
The user's answer to a tool call that must ask first: every action, and some reads that could send data out. It covers one call, or, for actions on an article's state, that tool for the rest of the conversation. An unanswered request waits; sending a new message instead rejects it.
_Avoid_: Confirmation, permission, consent

**Starter prompt**:
A prompt that belongs to an agent and is offered when a conversation with it is still empty.
_Avoid_: Suggestion (that is a task), preset command

**Custom instructions**:
The user's own standing instructions for every conversation, whichever agent it runs as. Tasks do not use them.
_Avoid_: System prompt, additional instructions

**Additional instructions**:
The user's own instructions for one task, added to its built-in prompt.
_Avoid_: Custom instructions

**Preset command**:
A named, reusable prompt the user picks with `/` and can edit before sending. It belongs to the user and works with any agent.
_Avoid_: Slash command, prompt template, shortcut
