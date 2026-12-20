# Vercel AI SDK for all LLM calls

All model calls (conversations and tasks) go through the Vercel AI SDK, with its OpenAI, Anthropic and OpenAI-compatible providers, replacing the hand-written `chat(system, user)` wrapper over the `openai` SDK. It gives us streaming, a tool loop, reasoning output and a React chat hook in one maintained package that fits Next.js. Reasoning effort is set differently by each provider, so we map our own Off/Low/Medium/High scale onto each one.

## Considered Options

- **pi-ai** (`@mariozechner/pi-ai`): has a built-in model catalog and reportedly subscription OAuth, which would help with logging in through a ChatGPT or Claude subscription. Rejected because it was pre-1.0, we would write the React streaming layer ourselves, and subscription login is not committed (it waits on a terms review).
- **Our own layer** over `openai` and `@anthropic-ai/sdk`: rejected because streaming, tools and reasoning would each be written twice.
