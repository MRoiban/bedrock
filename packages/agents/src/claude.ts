import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { agentEnv } from "./proc";
import { fail, violation, type Adapter, type Profile, type ProviderStatus, type RunEvent, type RunRequest, type RunResult } from "./types";

/**
 * Claude through Anthropic's Agent SDK, which runs the Claude Code CLI with the login already on this host.
 * Each run is its own CLI process; the SDK owns that process.
 */

const TOOLS: Record<Profile, string[]> = { text: [], web: ["WebSearch", "WebFetch"] };
// The CLI returns a schema answer through this tool of its own.
const INTERNAL_TOOLS = new Set(["StructuredOutput"]);

// The preset describes tools this run does not have; without this the model writes out pretend tool calls.
const NO_TOOLS = "You have no tools in this session: no shell, files or web. Answer directly from the prompt, with only the answer.";
const WEB_ONLY = "Your only tools in this session are web search and web fetch. Reply with only the answer.";

type Query = typeof sdkQuery;

export class ClaudeAdapter implements Adapter {
  private queries = new Set<ReturnType<Query>>();
  constructor(private options: { bin?: string; query?: Query } = {}) {}

  async status(): Promise<ProviderStatus> {
    const bin = this.options.bin ?? Bun.which("claude");
    if (!bin) return { available: false, reason: "The Claude Code CLI is not installed for the daemon user." };
    try {
      const child = Bun.spawn([bin, "auth", "status"], { env: agentEnv({}, bin), stdout: "pipe", stderr: "ignore", timeout: 15_000 });
      const status = JSON.parse(await new Response(child.stdout).text()) as { loggedIn?: boolean; email?: string };
      return status.loggedIn ? { available: true, ...(status.email ? { account: status.email } : {}) }
        : { available: false, reason: "Claude is not signed in on this host. Run `claude auth login` as the daemon user." };
    } catch { return { available: false, reason: "Could not read Claude's sign-in status." }; }
  }

  async run(request: RunRequest, emit: (event: RunEvent) => void, signal: AbortSignal): Promise<RunResult> {
    const allowed = TOOLS[request.profile];
    const abort = new AbortController();
    const cancel = () => abort.abort();
    if (signal.aborted) cancel(); else signal.addEventListener("abort", cancel, { once: true });
    const bin = this.options.bin ?? Bun.which("claude");
    if (!bin) throw fail("AGENT_UNAVAILABLE", "The Claude Code CLI is not installed for the daemon user.", "Install it and sign in (`claude auth login`), or set AGENTS_CLAUDE_BIN.");
    const cwd = await mkdtemp(join(tmpdir(), "bedrock-agent-"));
    let model: string | null = request.model ?? null;
    let broke: Error | undefined;
    let messages: ReturnType<Query> | undefined;
    try {
      if (signal.aborted) throw fail("AGENT_CANCELLED", "The run was cancelled.", "Start it again if needed.");
      messages = (this.options.query ?? sdkQuery)({ prompt: request.prompt, options: {
        abortController: abort, cwd, env: agentEnv({}, bin),
        // Same harness identity a person gets in Claude Code; no settings, hooks or MCP servers of theirs.
        systemPrompt: { type: "preset", preset: "claude_code", append: allowed.length ? WEB_ONLY : NO_TOOLS }, settingSources: [], mcpServers: {}, strictMcpConfig: true,
        tools: allowed, allowedTools: allowed, permissionMode: "dontAsk",
        canUseTool: async name => allowed.includes(name) ? { behavior: "allow" } : { behavior: "deny", message: "This run's profile forbids tools." },
        persistSession: false, includePartialMessages: true,
        pathToClaudeCodeExecutable: bin,
        ...(request.model ? { model: request.model } : {}),
        ...(request.effort ? { effort: request.effort as "low" | "medium" | "high" } : {}),
        ...(request.schema ? { outputFormat: { type: "json_schema", schema: request.schema } } : {}),
      } });
      this.queries.add(messages);
      for await (const message of messages) {
        if (message.type === "system" && message.subtype === "init") model = message.model ?? model;
        else if (message.type === "stream_event") {
          const event = message.event;
          if (message.parent_tool_use_id === null && event.type === "content_block_delta" && event.delta.type === "text_delta") emit({ type: "text", text: event.delta.text });
        } else if (message.type === "assistant") {
          for (const block of message.message.content) {
            if (block.type !== "tool_use" && block.type !== "server_tool_use") continue;
            if (INTERNAL_TOOLS.has(block.name)) continue;
            if (allowed.includes(block.name)) emit({ type: "tool", name: block.name });
            else { broke = violation("claude", block.name); abort.abort(); }
          }
        } else if (message.type === "result") {
          if (broke) throw broke;
          if (message.subtype !== "success" || message.is_error) throw resultError(message.subtype, "result" in message ? String(message.result) : "");
          if (request.schema && message.structured_output === undefined) {
            throw fail("AGENT_BAD_OUTPUT", "Claude did not return structured output.", "Retry, or simplify the schema.");
          }
          return { text: message.result, model, ...(request.schema ? { value: message.structured_output } : {}) };
        }
      }
      throw broke ?? fail("AGENT_INTERRUPTED", "Claude stopped before answering.", "Retry the run; nothing was saved.");
    } catch (error) {
      if (broke) throw broke;
      if (signal.aborted) throw fail("AGENT_CANCELLED", "The run was cancelled.", "Start it again if you still need the answer.");
      if ((error as { code?: string }).code?.startsWith("AGENT_")) throw error;
      throw resultError("exception", (error as Error).message);
    } finally {
      if (messages) { this.queries.delete(messages); messages.close?.(); }
      signal.removeEventListener("abort", cancel);
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }

  async stop() { for (const query of this.queries) query.close?.(); }
}

function resultError(kind: string, detail: string) {
  if (/usage limit|rate limit|limit reached/i.test(detail)) return fail("AGENT_RATE_LIMITED", "The Claude plan's usage limit is reached.", "Wait for the limit to reset.");
  if (/log ?in|authenticat|unauthorized|401/i.test(detail)) return fail("AGENT_SIGNED_OUT", "Claude is not signed in on this host.", "Run `claude auth login` as the daemon user, then retry.");
  return fail("AGENT_FAILED", `Claude could not finish the run (${kind}): ${detail.slice(0, 300)}`, "Retry; if it persists, check `bedrock logs agents`.");
}
