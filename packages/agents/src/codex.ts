import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentEnv } from "./proc";
import { RpcChild } from "./rpc";
import { cleanSources, codexWebInput, failureSummary, mcpInput } from "./tool-events";
import { fail, parseAnswer, violation, type Adapter, type ModelInfo, type Profile, type ProviderStatus, type RunEvent, type RunMcpServer, type RunRequest, type RunResult } from "./types";

/**
 * Codex through its app-server, the interface OpenAI gives clients that embed Codex. One process serves every
 * run: it alone refreshes the login, so concurrent runs cannot race on the refresh token the way separate
 * `codex exec` processes do.
 */

/** Every Codex feature that hands the model a tool. Checked against a mock model in codex.lockdown.test.ts on each Codex upgrade. */
export const DISABLED_FEATURES = [
  "shell_tool", "unified_exec", "code_mode_host", "multi_agent", "plugins", "apps", "remote_plugin", "plugin_sharing",
  "browser_use", "browser_use_external", "in_app_browser", "computer_use", "view_image", "image_generation",
  "skill_search", "skill_mcp_dependency_install", "hooks", "tool_suggest", "goals", "sleep_tool",
];
/** Item types that mean the model used a tool. A `text` run that produces one is stopped. */
const TOOL_ITEMS = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall", "subAgentActivity", "webSearch", "imageView", "imageGeneration", "sleep"]);
const ALLOWED: Record<Profile, Set<string>> = { text: new Set(), web: new Set(["webSearch"]) };

// The app-server keeps about 0.6 MB per finished thread (measured 2026-12-05), so it is replaced now and then.
const RECYCLE_AFTER_THREADS = 200;
const IDLE_STOP_MS = 10 * 60_000;

type Turn = {
  emit(event: RunEvent): void; profile: Profile; mcpServers: Set<string>; text: string; error?: Error; turnId?: string; finish(error?: Error): void;
  /** Tool items this run may use, by item id, with when they started: only these get a `tool_done`. */
  tools: Map<string, number>;
  /** Messages Codex marked as commentary (on its way to the answer), by item id; the last one's text is kept apart. */
  commentary: Set<string>; lastCommentary: string;
};

export function threadConfig(profile: Profile, personalMcpServers: string[], runMcpServers?: Record<string, RunMcpServer>) {
  const mcp_servers: Record<string, unknown> = Object.fromEntries(personalMcpServers.map(name => [name, { enabled: false }]));
  for (const [name, server] of Object.entries(runMcpServers ?? {})) {
    mcp_servers[name] = {
      url: server.url,
      ...(server.headers && Object.keys(server.headers).length ? { http_headers: server.headers } : {}),
      enabled: true,
    };
  }
  return {
    web_search: profile === "web" ? "live" : "disabled",
    features: Object.fromEntries(DISABLED_FEATURES.map(name => [name, false])),
    // The login's own MCP servers belong to the person, not to pebble runs; only caller-supplied HTTP servers run.
    mcp_servers,
  };
}

function turnError(info: unknown, message: string) {
  const kind = typeof info === "string" ? info : Object.keys((info as object | null) ?? {})[0];
  if (kind === "usageLimitExceeded" || kind === "rateLimitExceeded") return fail("AGENT_RATE_LIMITED", "The Codex plan's usage limit is reached.", "Wait for the limit to reset; `bedrock agents` status shows when.");
  if (kind === "unauthorized") return fail("AGENT_SIGNED_OUT", "Codex is not signed in on this host.", "Run `codex login` as the daemon user, then retry.");
  return fail("AGENT_FAILED", `Codex could not finish the run: ${message}`, "Retry; if it persists, check `bedrock logs agents`.");
}

type CodexModel = { model: string; displayName: string; description?: string; hidden: boolean; isDefault?: boolean; inputModalities: string[]; supportedReasoningEfforts: { reasoningEffort: string }[]; defaultReasoningEffort: string };

/** Model ids the ChatGPT Web bridge adds to Codex (https://github.com/MRoiban/codex-chatgpt-web). */
export const WEB_PREFIX = "chatgpt-web/";

/**
 * Codex with an optional second home wired to the ChatGPT Web bridge. Models named `chatgpt-web/...` run in that
 * home; every other model runs in the usual one, so callers that never name a Web model are unaffected.
 */
export class CodexRoutes implements Adapter {
  constructor(private main: Adapter, private web?: Adapter) {}
  status() { return this.main.status(); }
  async models() {
    const [main, web] = await Promise.all([this.main.models(), this.web?.models().catch(() => []) ?? []]);
    return [...main, ...web.filter(model => model.id.startsWith(WEB_PREFIX)).map(model => ({ ...model, default: false }))];
  }
  run(request: RunRequest, emit: (event: RunEvent) => void, signal: AbortSignal) {
    if (!request.model?.startsWith(WEB_PREFIX)) return this.main.run(request, emit, signal);
    if (!this.web) throw fail("AGENT_MODEL_UNAVAILABLE", "ChatGPT Web models are not set up on this provider.", "Set AGENTS_CODEX_WEB_HOME to the Codex home that codex-chatgpt-web manages, then restart agents.");
    // ChatGPT Web models execute on the ChatGPT website and cannot call local HTTP MCP servers.
    const { mcpServers: _ignored, ...rest } = request;
    return this.web.run(rest, emit, signal);
  }
  async stop() { await Promise.all([this.main.stop(), this.web?.stop()]); }
}

export class CodexAdapter implements Adapter {
  private runtime: Promise<{ rpc: RpcChild; mcpServers: string[] }> | undefined;
  private turns = new Map<string, Turn>();
  private threads = 0;
  private idle?: Timer;

  /**
   * `keepThreads` stores each thread in the Codex home instead of keeping it in memory. The ChatGPT Web bridge
   * (codex-chatgpt-web) reads a turn's sandbox from that record and refuses turns it cannot find. The thread is
   * deleted when its run ends.
   */
  constructor(private options: { bin?: string; home?: string; extraArgs?: string[]; version: string; keepThreads?: boolean }) {}

  async status(): Promise<ProviderStatus> {
    try {
      const { rpc } = await this.start();
      const { account } = await rpc.call<{ account: { type: string; email?: string | null; planType?: string } | null }>("account/read", { refreshToken: false });
      if (!account) return { available: false, reason: "Codex is not signed in on this host. Run `codex login` as the daemon user." };
      const limits = await rpc.call("account/rateLimits/read", null, 10_000).catch(() => undefined);
      return { available: true, account: account.email ?? account.type, limits };
    } catch (error) { return { available: false, reason: (error as Error).message }; }
  }

  async models(): Promise<ModelInfo[]> {
    const { rpc } = await this.start();
    const found: ModelInfo[] = [];
    let cursor: string | null = null;
    do {
      const page: { data: CodexModel[]; nextCursor: string | null } = await rpc.call("model/list", { limit: 100, ...(cursor ? { cursor } : {}) }, 15_000);
      for (const model of page.data) {
        if (model.hidden) continue;
        found.push({
          id: model.model, name: model.displayName, ...(model.description ? { description: model.description } : {}),
          efforts: model.supportedReasoningEfforts.map(option => option.reasoningEffort), defaultEffort: model.defaultReasoningEffort,
          images: model.inputModalities.includes("image"), ...(model.isDefault ? { default: true } : {}),
        });
      }
      cursor = page.nextCursor;
    } while (cursor);
    this.settle();
    return found;
  }

  async run(request: RunRequest, emit: (event: RunEvent) => void, signal: AbortSignal): Promise<RunResult> {
    const { rpc, mcpServers } = await this.start();
    clearTimeout(this.idle);
    const cwd = await mkdtemp(join(tmpdir(), "bedrock-agent-"));
    let threadId: string | undefined;
    try {
      const started = await rpc.call<{ thread: { id: string }; model?: string }>("thread/start", {
        cwd, ephemeral: !this.options.keepThreads, approvalPolicy: "never", sandbox: "read-only", config: threadConfig(request.profile, mcpServers, request.mcpServers),
        ...(request.model ? { model: request.model } : {}),
      });
      threadId = started.thread.id;
      this.threads++;
      const allowedMcp = new Set(Object.keys(request.mcpServers ?? {}));
      const done = new Promise<void>((resolve, reject) => {
        this.turns.set(threadId!, { emit, profile: request.profile, mcpServers: allowedMcp, text: "", tools: new Map(), commentary: new Set(), lastCommentary: "", finish: error => error ? reject(error) : resolve() });
      });
      done.catch(() => {}); // awaited below; this only keeps an early failure from counting as unhandled
      const turn = this.turns.get(threadId)!;
      const interrupt = () => { if (turn.turnId) rpc.call("turn/interrupt", { threadId, turnId: turn.turnId }).catch(() => {}); turn.finish(fail("AGENT_CANCELLED", "The run was cancelled.", "Start it again if you still need the answer.")); };
      if (signal.aborted) interrupt(); else signal.addEventListener("abort", interrupt, { once: true });
      try {
        const begun = await rpc.call<{ turn: { id: string } }>("turn/start", {
          threadId, input: [{ type: "text", text: request.prompt, text_elements: [] }, ...(request.images ?? []).map(image => ({ type: "image", url: `data:${image.mime};base64,${image.data}` }))],
          ...(request.effort ? { effort: request.effort } : {}), ...(request.schema ? { outputSchema: request.schema } : {}),
          ...(request.reasoning ? { summary: "auto" } : {}),
        });
        turn.turnId = begun.turn.id;
        // A stop that arrived before the turn had an id could not interrupt it then.
        if (turn.error || signal.aborted) rpc.call("turn/interrupt", { threadId, turnId: turn.turnId }).catch(() => {});
        await done;
      } finally { signal.removeEventListener("abort", interrupt); }
      // A turn that only ever commented (no final message) still answered with that.
      const text = turn.text.trim() ? turn.text : turn.lastCommentary;
      if (!text.trim()) throw fail("AGENT_FAILED", "Codex returned an empty answer.", "Retry the run.");
      return { text, model: started.model ?? request.model ?? null, ...(request.schema ? { value: parseAnswer(text) } : {}) };
    } finally {
      if (threadId) this.turns.delete(threadId);
      // A kept thread was only needed while its turn ran (the bridge checks it then); it must not pile up with its pictures.
      if (threadId && this.options.keepThreads) await rpc.call("thread/delete", { threadId }, 10_000).catch(() => {});
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
      this.settle();
    }
  }

  async stop() {
    const runtime = this.runtime;
    this.runtime = undefined;
    clearTimeout(this.idle);
    if (runtime) await runtime.then(({ rpc }) => rpc.stop(), () => {});
  }

  private start() {
    return this.runtime ??= this.spawn().catch(error => { this.runtime = undefined; throw error; });
  }

  private async spawn() {
    const rpc = new RpcChild("Codex", this.options.bin ?? "codex", ["app-server", ...(this.options.extraArgs ?? [])],
      { env: agentEnv(this.options.home ? { CODEX_HOME: this.options.home } : {}, this.options.bin) }, false);
    rpc.handle({ notify: (method, params) => this.notified(rpc, method, params), request: (method, params) => this.requested(method, params) });
    try {
      // Same registration every Codex client makes; the name tells OpenAI which app is calling.
      await rpc.call("initialize", { clientInfo: { name: "bedrock", title: "Bedrock", version: this.options.version }, capabilities: { experimentalApi: false } });
      rpc.notify("initialized");
      const { config } = await rpc.call<{ config: { mcp_servers?: Record<string, unknown> | null } }>("config/read", { includeLayers: false });
      this.threads = 0;
      return { rpc, mcpServers: Object.keys(config.mcp_servers ?? {}) };
    } catch (error) {
      await rpc.stop();
      throw fail("AGENT_UNAVAILABLE", `Codex could not start: ${(error as Error).message}`, "Install the Codex CLI for the daemon user (`npm i -g @openai/codex`) or set AGENTS_CODEX_BIN.");
    }
  }

  private notified(rpc: RpcChild, method: string, params: any) {
    if (method === "$/exit") {
      if (this.runtime) void this.runtime.then(current => { if (current.rpc === rpc) this.runtime = undefined; }, () => {});
      for (const turn of this.turns.values()) turn.finish(fail("AGENT_INTERRUPTED", "Codex stopped during the run.", "Retry the run; nothing was saved."));
      return;
    }
    const turn = this.turns.get(params.threadId);
    if (!turn) return;
    if (method === "item/agentMessage/delta") turn.emit({ type: "text", text: params.delta, ...(turn.commentary.has(params.itemId) ? { commentary: true as const } : {}) });
    else if (method === "item/started" && params.item?.type === "agentMessage" && params.item.phase === "commentary") turn.commentary.add(params.item.id);
    else if (method === "item/reasoning/summaryTextDelta") turn.emit({ type: "reasoning", text: params.delta });
    else if (method === "item/reasoning/summaryPartAdded") turn.emit({ type: "reasoning", text: "\n\n" });
    else if (method === "item/started" && TOOL_ITEMS.has(params.item?.type)) {
      const item = params.item;
      const id = typeof item.id === "string" ? item.id : undefined;
      if (id) turn.tools.set(id, typeof item.startedAtMs === "number" ? item.startedAtMs : Date.now());
      if (item.type === "mcpToolCall" && typeof item.server === "string" && turn.mcpServers.has(item.server)) {
        const tool = item.tool ?? "mcp";
        turn.emit({ type: "tool", name: `${item.server}:${tool}`, ...(id ? { id, input: mcpInput(item.server, tool, item.arguments) } : {}) });
      } else if (ALLOWED[turn.profile].has(item.type)) {
        // Codex fills in a search's query only when it completes; the `tool_done` carries it.
        turn.emit({ type: "tool", name: item.type, ...(id ? { id } : {}) });
      } else {
        if (id) turn.tools.delete(id);
        this.stopTurn(rpc, params.threadId, turn, violation("codex", params.item.type));
      }
    } else if (method === "item/completed" && params.item?.type === "agentMessage") {
      // The answer is the last message that is not commentary.
      if (turn.commentary.has(params.item.id)) turn.lastCommentary = params.item.text ?? turn.lastCommentary;
      else turn.text = params.item.text ?? turn.text;
    } else if (method === "item/completed" && typeof params.item?.id === "string" && turn.tools.has(params.item.id)) turn.emit(toolDone(params.item, turn.tools));
    else if (method === "error" && params.willRetry === false) turn.error ??= turnError(params.error?.codexErrorInfo, params.error?.message ?? "unknown error");
    else if (method === "turn/completed") {
      const { status, error } = params.turn ?? {};
      turn.finish(status === "completed" ? turn.error : turn.error ?? turnError(error?.codexErrorInfo, error?.message ?? `turn ${status}`));
    }
  }

  /** Approvals and questions only arise when the model reached for a tool; nobody is there to answer, so the run ends. */
  private requested(method: string, params: any) {
    const turn = this.turns.get(params?.threadId);
    if (turn) void this.runtime?.then(({ rpc }) => this.stopTurn(rpc, params.threadId, turn, violation("codex", method)));
    return { decision: "decline" };
  }

  private stopTurn(rpc: RpcChild, threadId: string, turn: Turn, error: Error) {
    turn.error ??= error;
    if (turn.turnId) rpc.call("turn/interrupt", { threadId, turnId: turn.turnId }).catch(() => {});
    turn.finish(error);
  }

  /** Between runs: replace a runtime that has served many threads, and stop one nobody has used for a while. */
  private settle() {
    if (this.turns.size > 0) return;
    if (this.threads >= RECYCLE_AFTER_THREADS) return void this.stop();
    clearTimeout(this.idle);
    this.idle = setTimeout(() => { if (this.turns.size === 0) void this.stop(); }, IDLE_STOP_MS);
    this.idle.unref?.();
  }
}

/** The end of a tool item this run was allowed: how it went and, for web search, what it did and found. */
function toolDone(item: any, started: Map<string, number>): RunEvent {
  const startedAt = started.get(item.id)!;
  started.delete(item.id);
  const durationMs = typeof item.durationMs === "number" ? item.durationMs
    : typeof item.completedAtMs === "number" ? Math.max(0, item.completedAtMs - startedAt) : Math.max(0, Date.now() - startedAt);
  const ok = item.status === undefined ? true : item.status === "completed" && !item.error;
  const summary = !ok ? failureSummary(item.error?.message ?? `${item.type} ${item.status}`) : undefined;
  if (item.type === "webSearch") {
    const input = codexWebInput(item);
    const sources = cleanSources(item.results);
    return { type: "tool_done", id: item.id, ok, durationMs, ...(input ? { input } : {}), ...(sources ? { sources, summary: `${sources.length} result${sources.length === 1 ? "" : "s"}` } : {}), ...(summary ? { summary } : {}) };
  }
  return { type: "tool_done", id: item.id, ok, durationMs, ...(summary ? { summary } : {}) };
}
