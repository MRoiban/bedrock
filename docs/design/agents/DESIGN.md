# Agents: Bedrock as the provider of AI agents

Owner decisions, 2026-12-05 (binding):

1. Pebbles stop starting agent CLIs themselves. A provider pebble, `agents`, shipped in this repo
   (`packages/agents`), is the only place that does. The daemon is unchanged; ARCHITECTURE.md §2 already puts agent
   hosting in pebbles.
2. It supports the three major vendors: OpenAI (Codex), Anthropic (Claude) and Google (Antigravity).
3. It drives each vendor through the interface that vendor gives to client apps, the way T3 Code does, under
   Bedrock's own name, with the logins already on the host:
   - Codex: `codex app-server` (JSON-RPC), `initialize` with `clientInfo.name = "bedrock"`.
   - Claude: Anthropic's Agent SDK (`@anthropic-ai/claude-agent-sdk`) with the `claude_code` preset; the SDK runs the Claude Code CLI.
   - Antigravity: the Agent Client Protocol (`agy acp`), `clientInfo.name = "bedrock"`.
   It never reads a vendor's token files and never calls a vendor's model API directly.
4. Codex uses the owner's real `~/.codex` login by default (`AGENTS_CODEX_HOME` overrides).

Decisions made while building, open to change:

- **Runs are for the owner.** The vendors' subscription terms let a plan answer its owner's requests. The owner is
  the email in the provider's `AGENTS_OWNER` secret. Both the calling token's user and the person who started the
  run must be that email, or the run is refused (`AGENT_ACTOR_NOT_OWNER`). Owner jobs explicitly pass `job: true`.
  The provider refuses access without the owner secret, and the client rejects anonymous users.
- **Profiles fail closed.** `text` means the agent sees only the prompt; `web` adds web search. Each adapter
  removes tools where the vendor allows it, and also stops any run that starts a tool the profile forbids
  (`AGENT_PROFILE_VIOLATION`). A vendor that cannot honour a profile refuses it (`AGENT_PROFILE_UNSUPPORTED`):
  Antigravity remains disabled for both profiles until it can restrict tools before execution.
  Codex overrides developer instructions and refuses homes containing global instruction files.
- **No conversation state in text and web runs.** One prompt, one answer. Pebbles that need threads keep them in their own database.
- **Active runs end on restart.** The pebble's `runtime` service ends in-flight runs when it stops; callers get
  `AGENT_INTERRUPTED` and decide whether to retry. No agent process outlives the pebble.
- **The Codex runtime is shared and replaced.** One app-server serves all Codex runs (one process refreshes the
  login), is replaced after 200 threads (it keeps about 0.6 MB per thread) and stops after 10 idle minutes.
  New Codex runs wait while the old process drains. Claude uses one process per run.
- **Images, reasoning and model lists (2026-12-07).** Added for Einstein, a chat pebble. A run may carry
  pictures; each vendor gets them in its own client shape. Visible reasoning streams as its own event. `GET
  /v1/models` lists models through each vendor's client interface. All three are additive: old callers send
  and receive what they did.
- **ChatGPT Web models (2026-12-07).** `chatgpt-web/...` models run in a second Codex app-server on the home
  that codex-chatgpt-web manages (`AGENTS_CODEX_WEB_HOME`). That runtime keeps its threads, because the bridge
  checks each turn against Codex's stored record of it; measured 2026-12-07, an ephemeral thread is refused with
  "missing network access in trusted Codex environment context". Each kept thread is deleted (`thread/delete`)
  when its run ends. On this host the Web home's `auth.json` is a symlink to `~/.codex/auth.json`, so this second
  app-server shares the main Codex login: "one process refreshes the login" no longer holds when both are running,
  and a refresh race like the one between T3 Code and terminal sessions becomes possible.
- **Effort is judged by the vendor's model list (2026-12-07).** The run schema had a fixed list of levels. It
  needed an edit for each level a vendor added (`max`, then `ultra`, on one day) and let a level only Codex has
  reach Claude. The provider now holds no list: a run's effort is checked against what its vendor lists for the
  model (`Runs.effortFor`; the cases are in the reference). It fails open when the list is missing, so a vendor
  that cannot list its models still runs. Model lists are kept per vendor, so the check never starts another
  vendor's CLI.
- **Tool calls in detail (2026-12-08).** Asked for by Einstein, which shows a work timeline under each answer
  ("Searched 'otters'", "Read en.wikipedia.org/wiki/Otter"). `tool` gains an `id` and an `input`, a new
  `tool_done` reports the end with sources, and Codex commentary is marked. All additive: callers that read only
  `name` are unchanged. Only short summaries cross the wire (no tool output, page text, HTML arguments or
  credentials), because callers store and show them. Shapes were recorded from live runs: Codex 0.174.0 fills a
  web search's query, action and results only at `item/completed`; the Agent SDK sends one user message per tool
  result with a structured `tool_use_result`.
- **The agent profile, unsandboxed (owner decision, 2026-12-08).** Asked for by Einstein so its chats can run
  code, read uploaded files, keep a working folder, plan and ask the person. The owner chose no sandbox ("providers
  don't like us doing that"): the model gets a networked shell as the daemon user, so a web page or an uploaded
  file can steer it, and it can read the vendor logins and other pebbles' data. It is limited to callers the owner
  lists in `AGENTS_AGENT_CALLERS`, and to the owner's own runs like every profile. The caller owns the folder and
  its lifetime (Einstein keeps a chat's folder until 24 h after its last answer). Sessions are forked on every
  continuation so a chat app's branches (edit, regenerate, fork) each continue from the right answer; the
  provider deletes sessions idle 26 h, after their forks. Measured 2026-12-08 against Codex 0.174.0 and the Agent
  SDK 0.3.337: fork and resume survive an app-server restart and a deleted and recreated folder; Codex refuses to
  delete a thread while a fork refers to it; Claude's `AskUserQuestion` reaches `canUseTool` only when one is
  given; this host's Claude CLI adds tools for a person at a terminal (artifacts, push notifications, schedules),
  so the profile names its tools. Two-pebbles rule: only Einstein uses it so far.

Research behind this: `reports/Bedrock as the provider of agents.md` and `research_notes/Bedrock agent provider/` (both untracked).
