# Connecting a ChatGPT plan, and only ChatGPT

A user may connect their own ChatGPT plan as a provider's credentials (a plan connection), next to the API keys we already support. We use OpenAI's official Sign in with ChatGPT flow, which registers its own client and gives out tokens for `api.openai.com`. A prototype ran streaming chat, tool approval with a continuation, non-streaming summaries and token refresh against a real account before we decided this.

Only ChatGPT gets this. Anthropic does not allow third-party apps to use a Claude plan's sign-in, and Google limits it to a pilot with named apps. Users of those plans still connect with an API key. We will not imitate a vendor's own client, such as by reusing the Codex client ID or calling ChatGPT's private backend, even if the official flow lacks something: that can break or get the user's account restricted at any time.

The sign-in and a thin fetch adapter are our own code around the `@ai-sdk/openai` provider, so conversations and tasks keep using the Vercel AI SDK (see ADR 0001).

## Considered Options

- **A community provider package**: one follows the official flow, but it was very new and would handle the user's tokens. The adapter is small enough to own.
- **Running Codex app-server beside the app**: rejected because it adds a second process with its own agent loop, which competes with our tools and approval rules.
