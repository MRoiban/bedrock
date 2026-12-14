import { lstat, mkdtemp, rm, rmdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { query as sdkQuery, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { agentEnv } from "./proc";
import { workspace } from "./codex";
import { cleanSources, cleanUrl, claudeInput, failureSummary } from "./tool-events";
import { fail, violation, type Adapter, type ModelInfo, type PlanStep, type Profile, type ProviderStatus, type RunEvent, type RunHooks, type RunQuestion, type RunRequest, type RunResult } from "./types";

/**
 * Claude through Anthropic's Agent SDK, which runs the Claude Code CLI with the login already on this host.
 * Each run is its own CLI process; the SDK owns that process.
 */

const TOOLS: Record<Profile, string[]> = { text: [], web: ["WebSearch", "WebFetch"], agent: [] };
/**
 * The agent profile's tools, named: shell, files, helpers, to-dos, questions and tool search. Naming them keeps out
 * what this CLI adds for a person at a terminal (publishing artifacts, push notifications, schedules, worktrees).
 */
export const AGENT_TOOLS = ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "NotebookEdit", "Task", "TaskCreate", "TaskUpdate", "TaskList", "ToolSearch", "AskUserQuestion"];
const PLAN_TOOLS = new Set(["TaskCreate", "TaskUpdate", "TaskList"]);
// Bookkeeping, not work: never shown as a tool call.
const QUIET_TOOLS = new Set(["ToolSearch", ...PLAN_TOOLS]);
const AGENT_APPEND = "Your working folder is yours for this conversation: files you write there are still there in later turns. The person reads your text as you go.";
const UNANSWERED = "The person did not answer. Go on with your best judgement and say what you assumed.";
// The CLI returns a schema answer through this tool of its own.
const INTERNAL_TOOLS = new Set(["StructuredOutput"]);

// The preset describes tools this run does not have; without this the model writes out pretend tool calls.
const NO_TOOLS = "You have no tools in this session: no shell, files or web. Answer directly from the prompt, with only the answer.";
const WEB_ONLY = "Your only tools in this session are web search and web fetch. Reply with only the answer.";
const MCP_ONLY = "Your only tools in this session are the configured MCP tools (no shell, files or web). Reply with only the answer.";
const WEB_AND_MCP = "Your only tools in this session are web search, web fetch, and the configured MCP tools. Reply with only the answer.";

// The API's own (server-side) web tools do what WebSearch and WebFetch do, so the same profile allows them.
const SERVER_TOOLS: Record<string, string> = { web_search: "WebSearch", web_fetch: "WebFetch" };

function isAllowedTool(name: string, builtIn: string[], mcpNames: string[]) {
  return builtIn.includes(name) || builtIn.includes(SERVER_TOOLS[name] ?? "") || mcpNames.some(server => name.startsWith(`mcp__${server}__`));
}

type Query = typeof sdkQuery;

export class ClaudeAdapter implements Adapter {
  private discoveries = new Set<AbortController>();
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

  /** Asks a session that never receives a prompt, so no model is called. */
  async models(): Promise<ModelInfo[]> {
    const bin = this.options.bin ?? Bun.which("claude");
    if (!bin) return [];
    const abort = new AbortController();
    this.discoveries.add(abort);
    let cwd: string | undefined;
    let session: ReturnType<Query> | undefined;
    let timer: Timer | undefined;
    try {
      cwd = await mkdtemp(join(tmpdir(), "bedrock-agent-"));
      abort.signal.throwIfAborted();
      const idle = (async function* (): AsyncGenerator<SDKUserMessage> { if (!abort.signal.aborted) await new Promise(resolve => abort.signal.addEventListener("abort", resolve, { once: true })); })();
      session = (this.options.query ?? sdkQuery)({ prompt: idle, options: {
        abortController: abort, cwd, env: agentEnv({}, bin), settingSources: [], mcpServers: {}, strictMcpConfig: true, tools: [], persistSession: false, pathToClaudeCodeExecutable: bin,
      } });
      timer = setTimeout(() => abort.abort(new Error("Claude did not list its models in time.")), 20_000);
      const stopped = new Promise<never>((_, reject) => {
        if (abort.signal.aborted) reject(abort.signal.reason);
        else abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true });
      });
      const models = await Promise.race([session.supportedModels(), stopped]);
      return models.map(model => ({
        id: model.value, name: model.displayName, ...(model.description ? { description: model.description } : {}),
        efforts: model.supportsEffort ? model.supportedEffortLevels ?? ["low", "medium", "high"] : [], images: true,
        ...(model.value === "default" ? { default: true } : {}),
      }));
    } finally {
      clearTimeout(timer);
      this.discoveries.delete(abort);
      abort.abort();
      session?.close?.();
      if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }

  async run(request: RunRequest, emit: (event: RunEvent) => void, signal: AbortSignal, hooks: RunHooks = {}): Promise<RunResult> {
    const agent = request.profile === "agent";
    const allowed = agent ? [...AGENT_TOOLS, ...(request.web ? TOOLS.web : [])] : TOOLS[request.profile];
    const mcpEntries = Object.entries(request.mcpServers ?? {});
    const mcpNames = mcpEntries.map(([name]) => name);
    const mcpServers = Object.fromEntries(mcpEntries.map(([name, server]) => [
      name,
      { type: "http" as const, url: server.url, ...(server.headers && Object.keys(server.headers).length ? { headers: server.headers } : {}) },
    ]));
    const allowedTools = [...allowed, ...mcpNames.map(name => `mcp__${name}__*`)];
    const append = agent ? AGENT_APPEND : allowed.length
      ? (mcpNames.length ? WEB_AND_MCP : WEB_ONLY)
      : (mcpNames.length ? MCP_ONLY : NO_TOOLS);
    const abort = new AbortController();
    const cancel = () => abort.abort();
    if (signal.aborted) cancel(); else signal.addEventListener("abort", cancel, { once: true });
    const bin = this.options.bin ?? Bun.which("claude");
    if (!bin) throw fail("AGENT_UNAVAILABLE", "The Claude Code CLI is not installed for the daemon user.", "Install it and sign in (`claude auth login`), or set AGENTS_CLAUDE_BIN.");
    const cwd = agent ? await workspace(request.workspace) : await mkdtemp(join(tmpdir(), "bedrock-agent-"));
    // The CLI keeps a session per working folder; resuming one it does not have fails without saying why.
    if (agent && request.session && !await Bun.file(sessionFile(cwd, request.session)).exists()) throw sessionGone();
    let model: string | null = request.model ?? null;
    let broke: Error | undefined;
    let messages: ReturnType<Query> | undefined;
    let session: string | undefined;
    const plan = new Plan(emit);
    // Tool calls this run was allowed, by id, with when they started: only these get a `tool_done`.
    const calls = new Map<string, { name: string; at: number }>();
    const done = (id: string, ok: boolean, extra: Done = {}) => {
      const call = calls.get(id);
      if (!call) return;
      calls.delete(id);
      const { durationMs, ...rest } = extra;
      emit({ type: "tool_done", id, ok, durationMs: Math.round(durationMs ?? Date.now() - call.at), ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)) });
    };
    try {
      if (signal.aborted) throw fail("AGENT_CANCELLED", "The run was cancelled.", "Start it again if needed.");
      messages = (this.options.query ?? sdkQuery)({ prompt: claudePrompt(request), options: {
        abortController: abort, cwd, env: agentEnv({}, bin),
        // Same harness identity a person gets in Claude Code; no personal settings, hooks or MCP servers.
        systemPrompt: { type: "preset", preset: "claude_code", append }, settingSources: [], mcpServers, strictMcpConfig: true,
        tools: allowed, allowedTools,
        // An agent run has full access (the owner's choice, DESIGN.md); questions still come here to reach the person.
        ...(agent ? { permissionMode: "bypassPermissions" as const, allowDangerouslySkipPermissions: true } : { permissionMode: "dontAsk" as const }),
        canUseTool: async (name, input) => {
          if (!isAllowedTool(name, allowed, mcpNames)) return { behavior: "deny", message: "This run's profile forbids tools." };
          if (name === "AskUserQuestion" && agent) return { behavior: "allow", updatedInput: await askPerson(input, hooks) };
          return { behavior: "allow", updatedInput: input };
        },
        persistSession: agent, includePartialMessages: true,
        ...(agent && request.session ? { resume: request.session, forkSession: true } : {}),
        pathToClaudeCodeExecutable: bin,
        ...(request.model ? { model: request.model } : {}),
        // Checked against Claude's own model list before the run (Runs.effortFor), so this is a level Claude named.
        ...(request.effort ? { effort: request.effort as NonNullable<Options["effort"]> } : {}),
        ...(request.reasoning ? { thinking: { type: "adaptive" as const, display: "summarized" as const } } : {}),
        ...(request.schema ? { outputFormat: { type: "json_schema", schema: request.schema } } : {}),
      } });
      this.queries.add(messages);
      for await (const message of messages) {
        if (message.type === "system" && message.subtype === "init") {
          model = message.model ?? model;
          if (agent && !session && message.session_id) { session = message.session_id; emit({ type: "session", id: session }); }
        }
        else if (message.type === "stream_event") {
          const event = message.event;
          if (message.parent_tool_use_id === null && event.type === "content_block_delta" && event.delta.type === "text_delta") emit({ type: "text", text: event.delta.text });
          else if (message.parent_tool_use_id === null && event.type === "content_block_delta" && event.delta.type === "thinking_delta") emit({ type: "reasoning", text: event.delta.thinking });
        } else if (message.type === "assistant") {
          for (const block of message.message.content as any[]) {
            // Server tools answer inside the same message: their results arrive as blocks of their own.
            if (block.type === "web_search_tool_result" || block.type === "web_fetch_tool_result") { done(block.tool_use_id, !isToolError(block.content), serverResult(block)); continue; }
            if (block.type !== "tool_use" && block.type !== "server_tool_use") continue;
            if (INTERNAL_TOOLS.has(block.name)) continue;
            // A helper's own tool calls stay inside its row; the helper itself is shown.
            if (agent && message.parent_tool_use_id !== null) continue;
            if (agent && PLAN_TOOLS.has(block.name)) { plan.use(block); continue; }
            if (agent && QUIET_TOOLS.has(block.name)) continue;
            if (isAllowedTool(block.name, allowed, mcpNames)) {
              const id = typeof block.id === "string" ? block.id : undefined;
              if (id && calls.has(id)) continue;
              if (id) calls.set(id, { name: block.name, at: Date.now() });
              const input = claudeInput(block.name, block.input, mcpNames);
              emit({ type: "tool", name: block.name, ...(id ? { id } : {}), ...(input ? { input } : {}) });
            } else { broke = violation("claude", block.name); abort.abort(); }
          }
        } else if (message.type === "user" && message.parent_tool_use_id === null && Array.isArray(message.message.content)) {
          if (agent) for (const block of message.message.content as any[]) if (block?.type === "tool_result") plan.result(block);
          const results = (message.message.content as any[]).filter(block => block?.type === "tool_result" && calls.has(block.tool_use_id));
          for (const block of results) {
            // The structured result belongs to this call only when the message answers one call.
            const structured = results.length === 1 ? message.tool_use_result : undefined;
            done(block.tool_use_id, !block.is_error, clientResult(calls.get(block.tool_use_id)!.name, structured, block));
          }
        } else if (message.type === "result") {
          if (broke) throw broke;
          if (message.subtype !== "success" || message.is_error) throw resultError(message.subtype, "result" in message ? String(message.result) : "");
          if (request.schema && message.structured_output === undefined) {
            throw fail("AGENT_BAD_OUTPUT", "Claude did not return structured output.", "Retry, or simplify the schema.");
          }
          return { text: message.result, model, ...(request.schema ? { value: message.structured_output } : {}), ...(session ? { session } : {}) };
        }
      }
      throw broke ?? fail("AGENT_INTERRUPTED", "Claude stopped before answering.", "Retry the run; nothing was saved.");
    } catch (error) {
      if (broke) throw broke;
      if (signal.aborted) throw fail("AGENT_CANCELLED", "The run was cancelled.", "Start it again if you still need the answer.");
      if ((error as { code?: string }).code?.startsWith("AGENT_")) throw error;
      if (agent && request.session && !session && /no conversation found|session/i.test((error as Error).message)) throw sessionGone();
      throw resultError("exception", (error as Error).message);
    } finally {
      if (messages) { this.queries.delete(messages); messages.close?.(); }
      signal.removeEventListener("abort", cancel);
      if (!agent) await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Deletes an agent session's transcript; the CLI keeps them per working folder. */
  async forget(session: string, folder: string) {
    await forgetClaudeSession(join(homedir(), ".claude", "projects"), folder, session);
  }

  async stop() {
    for (const discovery of this.discoveries) discovery.abort();
    for (const query of this.queries) query.close?.();
  }
}

/** A plain prompt, or one user message whose pictures come before its text (Anthropic's advice for image prompts). */
function claudePrompt(request: RunRequest): string | AsyncIterable<SDKUserMessage> {
  if (!request.images?.length) return request.prompt;
  const content = [
    ...request.images.map(image => ({ type: "image" as const, source: { type: "base64" as const, media_type: image.mime, data: image.data } })),
    { type: "text" as const, text: request.prompt },
  ];
  return (async function* () { yield { type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: "" } satisfies SDKUserMessage; })();
}

function resultError(kind: string, detail: string) {
  if (/usage limit|rate limit|limit reached/i.test(detail)) return fail("AGENT_RATE_LIMITED", "The Claude plan's usage limit is reached.", "Wait for the limit to reset.");
  if (/log ?in|authenticat|unauthorized|401/i.test(detail)) return fail("AGENT_SIGNED_OUT", "Claude is not signed in on this host.", "Run `claude auth login` as the daemon user, then retry.");
  return fail("AGENT_FAILED", `Claude could not finish the run (${kind}): ${detail.slice(0, 300)}`, "Retry; if it persists, check `bedrock logs agents`.");
}

type Done = { durationMs?: number | undefined; summary?: string | undefined; sources?: ReturnType<typeof cleanSources> };

/** What a client tool's result tells: hits for a search, the status for a fetch, the first line of a failure. */
function clientResult(name: string, structured: unknown, block: { is_error?: boolean; content?: unknown }): Done {
  if (block.is_error) return { summary: failureSummary(typeof block.content === "string" ? block.content : (block.content as { text?: string }[] | undefined)?.find(part => part?.text)?.text) };
  const result = structured as any;
  if (!result || typeof result !== "object" || result.detachedToolCall) return {};
  if (name === "WebSearch" && Array.isArray(result.results)) {
    const sources = cleanSources(result.results.flatMap((entry: any) => Array.isArray(entry?.content) ? entry.content : []));
    const durationMs = typeof result.durationSeconds === "number" ? result.durationSeconds * 1000 : undefined;
    return { durationMs, sources, summary: sources ? `${sources.length} result${sources.length === 1 ? "" : "s"}` : undefined };
  }
  if (name === "WebFetch" && typeof result.code === "number") {
    return { durationMs: typeof result.durationMs === "number" ? result.durationMs : undefined, summary: `HTTP ${result.code}${result.codeText ? ` ${result.codeText}` : ""}` };
  }
  return {};
}

const isToolError = (content: unknown) => !!content && typeof content === "object" && !Array.isArray(content) && /_error$/.test(String((content as { type?: string }).type));

/** Results of the API's own web tools: hits with titles for a search, the address for a fetch. */
function serverResult(block: { type: string; content: any }): Done {
  if (isToolError(block.content)) return { summary: failureSummary(String(block.content.error_code ?? "failed")) };
  if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
    const sources = cleanSources(block.content);
    return { sources, summary: sources ? `${sources.length} result${sources.length === 1 ? "" : "s"}` : undefined };
  }
  const url = cleanUrl(block.content?.url);
  return url ? { sources: [{ title: new URL(url).host, url }] } : {};
}

/** AskUserQuestion's input with the person's answers filled in, as the CLI expects them (by question text). */
async function askPerson(input: Record<string, unknown>, hooks: RunHooks) {
  const asked = Array.isArray(input.questions) ? input.questions as any[] : [];
  const questions: RunQuestion[] = asked.map((entry, index) => ({
    id: `q${index + 1}`, question: String(entry?.question ?? "").slice(0, 1000),
    ...(typeof entry?.header === "string" ? { header: entry.header.slice(0, 60) } : {}),
    options: (Array.isArray(entry?.options) ? entry.options : []).slice(0, 8).map((option: any) => ({
      label: String(option?.label ?? "").slice(0, 200), ...(typeof option?.description === "string" ? { description: option.description.slice(0, 400) } : {}),
    })),
    ...(entry?.multiSelect ? { multiSelect: true } : {}),
  }));
  const answers = questions.length && hooks.ask ? await hooks.ask(questions) : null;
  return { ...input, answers: Object.fromEntries(questions.map(question => [question.question, answers?.[question.id]?.length ? answers[question.id]!.join(", ") : UNANSWERED])) };
}

/** The agent's to-do list from its TaskCreate / TaskUpdate calls, sent whole each time it changes. */
class Plan {
  private steps = new Map<string, PlanStep>();
  private pending = new Map<string, string>();
  constructor(private emit: (event: RunEvent) => void) {}

  use(block: { id?: string; name: string; input?: any }) {
    if (block.name === "TaskCreate" && typeof block.input?.subject === "string") {
      // The task's number comes with the result; until then the call's id stands in for it.
      const key = `call:${block.id}`;
      this.steps.set(key, { step: block.input.subject.slice(0, 300), status: "pending" });
      if (block.id) this.pending.set(block.id, key);
      this.send();
    } else if (block.name === "TaskUpdate" && block.input?.taskId !== undefined) {
      const key = String(block.input.taskId);
      const step = this.steps.get(key);
      if (!step) return;
      if (block.input.status === "deleted") this.steps.delete(key);
      else {
        if (typeof block.input.subject === "string") step.step = block.input.subject.slice(0, 300);
        if (typeof block.input.status === "string") step.status = block.input.status === "completed" ? "completed" : block.input.status === "in_progress" ? "inProgress" : "pending";
      }
      this.send();
    }
  }

  result(block: { tool_use_id?: string; content?: unknown }) {
    const key = block.tool_use_id ? this.pending.get(block.tool_use_id) : undefined;
    if (!key) return;
    this.pending.delete(block.tool_use_id!);
    const text = typeof block.content === "string" ? block.content : Array.isArray(block.content) ? block.content.map((part: any) => part?.text ?? "").join(" ") : "";
    const number = /#(\d+)/.exec(text)?.[1];
    const step = this.steps.get(key);
    if (!number || !step) return;
    // Keep the order the tasks were made in.
    this.steps = new Map([...this.steps].map(([name, value]) => name === key ? [number, value] : [name, value]));
  }

  private send() { this.emit({ type: "plan", steps: [...this.steps.values()].map(step => ({ ...step })) }); }
}

/** Where the Claude CLI keeps a working folder's sessions: `~/.claude/projects/<folder, non-alphanumerics as "-">`. */
const project = (folder: string) => resolve(folder).replace(/[^a-zA-Z0-9]/g, "-");
const sessionsDir = (folder: string) => join(homedir(), ".claude", "projects", project(folder));

export async function forgetClaudeSession(root: string, folder: string, session: string) {
  if (!folder.startsWith("/") || folder.includes("\0") || folder.split("/").includes("..") || !/^[a-zA-Z0-9_-]{1,128}$/.test(session)) {
    throw fail("INVALID_AGENT_RUN", "Invalid session record.", "Verify the session id and absolute workspace.");
  }
  const dir = join(root, project(folder));
  try {
    if (!(await lstat(dir)).isDirectory()) throw fail("INVALID_AGENT_RUN", "Unsafe session directory.", "Check the Claude project folder.");
    await rm(join(dir, session + ".jsonl"), { force: true });
    await rm(join(dir, session), { recursive: true, force: true });
    // Notes and concurrent sessions belong to the project. Only remove an empty directory.
    await rmdir(dir).catch(error => { if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error; });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
const sessionFile = (folder: string, session: string) => join(sessionsDir(folder), `${session}.jsonl`);
const sessionGone = () => fail("AGENT_SESSION_GONE", "That agent session no longer exists.", "Start a new session: send the conversation again without `session`.");
