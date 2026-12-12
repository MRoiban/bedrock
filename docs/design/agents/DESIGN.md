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
- **No conversation state.** One prompt, one answer. Pebbles that need threads keep them in their own database.
- **Nothing survives a restart.** The pebble's `runtime` service ends in-flight runs when it stops; callers get
  `AGENT_INTERRUPTED` and decide whether to retry. No agent process outlives the pebble.
- **The Codex runtime is shared and replaced.** One app-server serves all Codex runs (one process refreshes the
  login), is replaced after 200 threads (it keeps about 0.6 MB per thread) and stops after 10 idle minutes.
  New Codex runs wait while the old process drains. Claude uses one process per run.
- **Left out of v1:** tools a caller gives to a run (MCP), images, approvals, per-caller quotas, a status page.

Research behind this: `reports/Bedrock as the provider of agents.md` and `research_notes/Bedrock agent provider/` (both untracked).
