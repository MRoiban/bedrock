# AI agents

Part of the [author guide](../AGENTS.md).

## AI agents

Never spawn `codex`, `claude` or another agent CLI from a pebble, and never read their login files. Ask the
host's `agents` provider pebble:

```ts
import { definePebble, detached } from "bedrock";
import { agents } from "bedrock/agents";

routes: { "POST /api/rewrite": detached(async (request, _server, ctx) => {
  const { text } = await request.json();
  const answer = await agents.run({
    prompt: `Rewrite this more plainly:\n\n${text}`,
    user: ctx.user,                 // anonymous requests are refused
    schema: { type: "object", properties: { rewrite: { type: "string" } }, required: ["rewrite"], additionalProperties: false },
    signal: request.signal,         // the run stops when the browser goes away
  });
  return Response.json(answer.value);  // validate it like any other input
}) },
```

Options include `provider` (`"codex"` by default or `"claude"`), `profile` (`"text"` default: the agent sees
only your prompt; `"web"`: it may also search the web), `model`, `effort`
(one of the `efforts` that `agents.models()` lists for the model; any other throws `AGENT_EFFORT_UNSUPPORTED`,
and a model with no `efforts` runs without one), `schema` (JSON Schema, answer returned parsed as `value`), `timeoutMs` (default 2 minutes, at
most 45), `images` (up to 16 `{ mime, data }`: base64 PNG/JPEG/WebP/GIF without a `data:` prefix, 20 MB each,
50 MB in all), `signal`, `onEvent` (`{ type: "text", text, commentary? }` chunks, `{ type: "tool", name, id?, input? }`
then `{ type: "tool_done", id, ok, durationMs?, input?, summary?, sources? }` for each tool call, and
`{ type: "reasoning", text }` for the model's visible reasoning; see the reference for what `input`, `summary` and
`sources` hold and what is never forwarded). The result is `{ text, value?, model, session? }`.
`profile: "agent"` (callers the owner lists in the provider's `AGENTS_AGENT_CALLERS` only) gives the vendor's whole
harness, unsandboxed, in `workspace` (an existing directory your pebble owns), with `web` for search and `session`
to fork an earlier run under the same caller, provider and workspace. Omit the model to reuse a recorded
Codex selection. Sessions expire after 26 h idle. On `AGENT_SESSION_GONE`, start a fresh run.
Failed cleanup attempts release the session for reuse. The profile adds `session`,
`plan` and `question` events; answer a question with `agents.answer(questionId, { [id]: [labels or text] })`.
`agents.status()` tells you which providers can run and why not; `agents.models()` lists each provider's models
(`{ id, name, description?, efforts, defaultEffort?, images, default? }`) for a picker. Codex also lists ChatGPT
Web models (`chatgpt-web/...`) when the provider has `AGENTS_CODEX_WEB_HOME` set.
Status includes live queue counts and vendor details cached for up to one minute. Antigravity remains disabled.

Rules:

- Call it from a detached route, a `{ transaction: false }` job, a socket or a service: a run takes seconds to
  minutes and must never hold a database slot.
- Runs, answers, models and status require the provider's `AGENTS_OWNER` email. For user actions always pass `user: ctx.user`.
  Anonymous or non-owner runs throw `AGENT_ACTOR_NOT_OWNER`. Hide AI features from other users.
  For an owner job use `agents.run({ prompt, job: true })`. Never forward a client-supplied job flag or actor.
- For text and web runs, keep history in your tables and include it in the prompt.
- Text and web runs have no shell or file tools. Supply only the MCP servers a run needs. The agent profile has full host access.
- Errors are `BedrockError`s with codes such as `AGENT_BUSY`, `AGENT_TIMEOUT`, `AGENT_RATE_LIMITED`,
  `AGENT_SIGNED_OUT`, `AGENT_UNAVAILABLE`, `AGENT_INTERRUPTED`, `AGENT_PROFILE_VIOLATION`; show the message, and
  retry only `AGENT_BUSY` and `AGENT_INTERRUPTED`.

On the provider, set the required `AGENTS_OWNER` secret to the subscription owner's creator email and
restart. Codex refuses a home containing `AGENTS.md` or `AGENTS.override.md`. In that case sign in to a
clean Codex home and set `AGENTS_CODEX_HOME` on the provider.

The owner then configures each caller on the host.

```sh
bedrock pebble-token create agents --name <pebble> --permissions profile:caller --as <owner email> --json
printf '%s' "https://agents.<domain>" | bedrock secrets set <pebble> AGENTS_URL
printf '%s' "<token>" | bedrock secrets set <pebble> AGENTS_TOKEN --restart
```

Tests: `const undo = agents.use(async run => ({ text: "stub", value: {...}, model: null }))` answers runs without
the provider; call `undo()` afterwards. Under `bedrock dev`, set `AGENTS_URL` and `AGENTS_TOKEN` in your shell
to use a real provider, or use `agents.use`.
