import { mkdtemp, rm } from "node:fs/promises";
import { lstatSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { agentEnv } from "./proc";
import { RpcChild } from "./rpc";
import { stat } from "node:fs/promises";
import { cleanSources, codexWebInput, commandInput, failureSummary, fileInput, mcpInput } from "./tool-events";
import { fail, parseAnswer, violation, type Adapter, type ModelInfo, type PlanStep, type Profile, type ProviderStatus, type RunEvent, type RunMcpServer, type RunRequest, type RunResult, type ToolInput } from "./types";

/**
 * Codex through its app-server, the interface OpenAI gives clients that embed Codex. One process serves every
 * run: it alone refreshes the login, so concurrent runs cannot race on the refresh token the way separate
 * `codex exec` processes do.
 */

/** Every Codex feature that hands the model a tool. Checked against a mock model in codex.lockdown.test.ts on each Codex upgrade. */
export const DISABLED_FEATURES = [
  "shell_tool", "unified_exec", "code_mode_host", "multi_agent", "plugins", "apps", "remote_plugin", "plugin_sharing",
  "browser_use", "browser_use_external", "in_app_browser", "computer_use", "view_image", "image_generation",
  "memories", "skill_search", "skill_mcp_dependency_install", "hooks", "tool_suggest", "goals", "sleep_tool",
];
/** Item types that mean the model used a tool. A `text` run that produces one is stopped. */
const TOOL_ITEMS = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall", "subAgentActivity", "webSearch", "imageView", "imageGeneration", "sleep"]);
const ALLOWED: Record<Profile, Set<string>> = { text: new Set(), web: new Set(["webSearch"]), agent: TOOL_ITEMS };
/**
 * The agent profile keeps Codex's own harness (shell, file edits, helpers, plan, image viewing) and turns off what
 * reaches past the run: image generation (not asked for), the login's apps, plugins and skills, desktop browser and
 * computer use, hooks, goals, and sleeping (a chat run has nothing to wait for).
 */
export const AGENT_DISABLED_FEATURES = [
  "image_generation", "apps", "plugins", "remote_plugin", "plugin_sharing", "browser_use", "browser_use_external", "in_app_browser",
  "computer_use", "skill_search", "skill_mcp_dependency_install", "hooks", "tool_suggest", "goals", "sleep_tool",
];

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

export function threadConfig(profile: Profile, personalMcpServers: string[], runMcpServers?: Record<string, RunMcpServer>, web = false) {
  const mcp_servers: Record<string, unknown> = Object.fromEntries(personalMcpServers.map(name => [name, { enabled: false }]));
  for (const [name, server] of Object.entries(runMcpServers ?? {})) {
    mcp_servers[name] = {
      url: server.url,
      ...(server.headers && Object.keys(server.headers).length ? { http_headers: server.headers } : {}),
      enabled: true,
    };
  }
  return {
    project_doc_max_bytes: 0,
    web_search: profile === "web" || (profile === "agent" && web) ? "live" : "disabled",
    features: Object.fromEntries((profile === "agent" ? AGENT_DISABLED_FEATURES : DISABLED_FEATURES).map(name => [name, false])),
    // The login's own MCP servers belong to the person, not to pebble runs; only caller-supplied HTTP servers run.
    mcp_servers,
    ...(profile === "agent" ? { "tools.update_plan.enabled": true } : {}),
  };
}

/** `/bin/bash -lc "python …"` → `python …`: the command the model wrote, not the wrapper Codex runs it in. */
export function unwrapCommand(command: unknown) {
  if (typeof command !== "string") return command;
  const wrapped = /^\/bin\/(?:ba|z)?sh -l?c (['"])([\s\S]*)\1$/.exec(command.trim());
  return wrapped ? wrapped[2]!.replace(/\\(["\\$`])/g, "$1") : command;
}

function turnError(info: unknown, message: string) {
  const kind = typeof info === "string" ? info : Object.keys((info as object | null) ?? {})[0];
  if (kind === "usageLimitExceeded" || kind === "rateLimitExceeded") return fail("AGENT_RATE_LIMITED", "The Codex plan's usage limit is reached.", "Wait for the limit to reset; `bedrock agents` status shows when.");
  if (kind === "unauthorized") return fail("AGENT_SIGNED_OUT", "Codex is not signed in on this host.", "Run `codex login` as the daemon user, then retry.");
  return fail("AGENT_FAILED", `Codex could not finish the run: ${message}`, "Retry; if it persists, check `bedrock logs agents`.");
}

const cancelled = () => fail("AGENT_CANCELLED", "The run was cancelled.", "Start it again if you still need the answer.");

function untilReady<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise((resolve, reject) => {
    const abort = () => reject(cancelled());
    signal.addEventListener("abort", abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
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
    const [main, web] = await Promise.all([this.mainModels(), this.webModels().catch(() => [])]);
    return [...main, ...web];
  }
  mainModels() { return this.main.models(); }
  async webModels() {
    const models = await this.web?.models() ?? [];
    return models.filter(model => model.id.startsWith(WEB_PREFIX)).map(model => ({ ...model, default: false }));
  }
  run(request: RunRequest, emit: (event: RunEvent) => void, signal: AbortSignal) {
    if (!request.model?.startsWith(WEB_PREFIX)) return this.main.run(request, emit, signal);
    if (!this.web) throw fail("AGENT_MODEL_UNAVAILABLE", "ChatGPT Web models are not set up on this provider.", "Set AGENTS_CODEX_WEB_HOME to the Codex home that codex-chatgpt-web manages, then restart agents.");
    // ChatGPT Web models execute on the ChatGPT website and cannot call local HTTP MCP servers.
    const { mcpServers: _ignored, ...rest } = request;
    return this.web.run(rest, emit, signal);
  }
  async forget(id: string, folder: string, model: string | null) {
    const owner = model == null ? undefined : model.startsWith(WEB_PREFIX) ? this.web : this.main;
    if (!owner?.forget) throw fail("AGENT_UNAVAILABLE", "Cannot confirm this session's Codex home.", "Keep the record until its original home is available.");
    await owner.forget(id, folder, model);
  }
  async stop() { await Promise.all([this.main.stop(), this.web?.stop()]); }
}

export class CodexAdapter implements Adapter {
  private runtime: Promise<{ rpc: RpcChild; mcpServers: string[] }> | undefined;
  private turns = new Map<string, Turn>();
  private active = 0;
  private threads = 0;
  private draining: PromiseWithResolvers<void> | undefined;
  private closing: Promise<void> | undefined;
  private child: RpcChild | undefined;
  private stopped = false;
  private idle?: Timer;
  private keepUntil = 0;

  /**
   * `keepThreads` stores each thread in the Codex home instead of keeping it in memory. The ChatGPT Web bridge
   * (codex-chatgpt-web) reads a turn's sandbox from that record and refuses turns it cannot find. The thread is
   * deleted when its run ends.
   */
  constructor(private options: { bin?: string; prefixArgs?: string[]; home?: string; extraArgs?: string[]; version: string; recycleAfter?: number; keepThreads?: boolean }) {}

  // Disabling project docs leaves global instructions in place, even for an ephemeral thread.
  private checkHome() {
    const home = this.options.home ?? (process.env.CODEX_HOME || join(homedir(), ".codex"));
    for (const name of ["AGENTS.md", "AGENTS.override.md"]) {
      if (lstatSync(join(home, name), { throwIfNoEntry: false })) {
        throw fail("AGENT_UNAVAILABLE", "The Codex home contains personal instructions.", "Sign in with a clean CODEX_HOME and set AGENTS_CODEX_HOME to that directory.");
      }
    }
  }

  async status(): Promise<ProviderStatus> {
    if (this.stopped || this.draining || this.closing) return { available: false, reason: "Codex is restarting." };
    this.active++;
    clearTimeout(this.idle);
    try {
      this.checkHome();
      const { rpc } = await this.start();
      const { account } = await rpc.call<{ account: { type: string; email?: string | null; planType?: string } | null }>("account/read", { refreshToken: false });
      if (!account) return { available: false, reason: "Codex is not signed in on this host. Run `codex login` as the daemon user." };
      const limits = await rpc.call("account/rateLimits/read", null, 10_000).catch(() => undefined);
      return { available: true, account: account.email ?? account.type, limits };
    } catch (error) { return { available: false, reason: (error as Error).message }; }
    finally { this.release(); }
  }

  private async withServer<T>(action: (rpc: RpcChild) => Promise<T>): Promise<T> {
    if (this.stopped || this.draining || this.closing) throw fail("AGENT_INTERRUPTED", "Codex is restarting.", "Retry after the restart.");
    this.checkHome();
    clearTimeout(this.idle);
    this.active++;
    try { return await action((await this.start()).rpc); }
    finally { this.release(); }
  }

  models(): Promise<ModelInfo[]> {
    return this.withServer(rpc => this.listModels(rpc));
  }

  private async listModels(rpc: RpcChild): Promise<ModelInfo[]> {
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
    return found;
  }

  async run(request: RunRequest, emit: (event: RunEvent) => void, signal: AbortSignal): Promise<RunResult> {
    // Reserve before any await. The last reservation closes admission until all starters and turns finish.
    while (this.draining || this.closing) await untilReady(this.draining?.promise ?? this.closing!, signal);
    if (this.stopped) throw fail("AGENT_INTERRUPTED", "Codex is stopping.", "Retry after the restart.");
    if (signal.aborted) throw cancelled();
    this.checkHome();
    clearTimeout(this.idle);
    this.active++;
    if (++this.threads >= (this.options.recycleAfter ?? RECYCLE_AFTER_THREADS)) this.draining = Promise.withResolvers<void>();
    try {
      const { rpc, mcpServers } = await untilReady(this.start(), signal);
      return await this.runThread(rpc, mcpServers, request, emit, signal);
    } finally { this.keepUntil = Date.now() + IDLE_STOP_MS; this.release(); }
  }

  private async runThread(rpc: RpcChild, mcpServers: string[], request: RunRequest, emit: (event: RunEvent) => void, signal: AbortSignal): Promise<RunResult> {
    const agent = request.profile === "agent";
    const cwd = agent ? await workspace(request.workspace) : await mkdtemp(join(tmpdir(), "bedrock-agent-"));
    let threadId: string | undefined;
    try {
      if (signal.aborted) throw cancelled();
      this.checkHome();
      const config = threadConfig(request.profile, mcpServers, request.mcpServers, request.web);
      // An agent run continues a session by forking it, so the session it came from stays as it was.
      const starting = agent && request.session
        ? rpc.call<{ thread: { id: string }; model?: string }>("thread/fork", {
          threadId: request.session, cwd, ephemeral: false, approvalPolicy: "never", sandbox: "danger-full-access", config, ...(request.model ? { model: request.model } : {}),
        }).catch(error => { throw /not found|no such|unknown|missing|does not exist/i.test((error as Error).message) ? sessionGone() : error; })
        : rpc.call<{ thread: { id: string }; model?: string }>("thread/start", {
          ...(!agent ? {
            baseInstructions: "You are Codex responding to a single request from Bedrock.",
            developerInstructions: "Answer the supplied prompt directly. Do not ask for user input.",
          } : {}),
          cwd, ephemeral: agent ? false : !this.options.keepThreads, approvalPolicy: "never", sandbox: agent ? "danger-full-access" : "read-only", config,
          ...(request.model ? { model: request.model } : {}),
        });
      const started = await untilReady(starting, signal).catch(error => {
        if (signal.aborted && (agent || this.options.keepThreads)) {
          // A persistent thread may appear after the caller has gone, before we could publish its id.
          this.active++;
          void starting.then(({ thread }) => rpc.call("thread/delete", { threadId: thread.id }, 10_000))
            .catch(error => console.warn("[agents] late Codex thread cleanup failed", (error as Error).message))
            .finally(() => this.release());
        }
        throw error;
      });
      threadId = started.thread.id;
      if (signal.aborted) {
        if (agent) await rpc.call("thread/delete", { threadId }, 10_000).catch(() => {});
        throw cancelled();
      }
      if (agent) emit({ type: "session", id: threadId });
      const allowedMcp = new Set(Object.keys(request.mcpServers ?? {}));
      const done = new Promise<void>((resolve, reject) => {
        this.turns.set(threadId!, { emit, profile: request.profile, mcpServers: allowedMcp, text: "", tools: new Map(), commentary: new Set(), lastCommentary: "", finish: error => error ? reject(error) : resolve() });
      });
      const turn = this.turns.get(threadId)!;
      const interrupt = () => this.stopTurn(rpc, threadId!, turn, cancelled());
      signal.addEventListener("abort", interrupt, { once: true });
      try {
        const starting = rpc.call<{ turn: { id: string } }>("turn/start", {
          threadId, input: [{ type: "text", text: request.prompt, text_elements: [] }, ...(request.images ?? []).map(image => ({ type: "image", url: `data:${image.mime};base64,${image.data}` }))],
          ...(request.effort ? { effort: request.effort } : {}), ...(request.schema ? { outputSchema: request.schema } : {}),
          ...(request.reasoning ? { summary: "auto" } : {}),
        });
        // An early cancellation must still interrupt the turn when its id eventually arrives.
        const ready = starting.then(({ turn: begun }) => {
          turn.turnId = begun.id;
          if (turn.error || signal.aborted) rpc.call("turn/interrupt", { threadId, turnId: turn.turnId }).catch(() => {});
        });
        await Promise.all([ready, done]);
      } finally { signal.removeEventListener("abort", interrupt); }
      // A turn that only ever commented (no final message) still answered with that.
      const text = turn.text.trim() ? turn.text : turn.lastCommentary;
      if (!text.trim()) throw fail("AGENT_FAILED", "Codex returned an empty answer.", "Retry the run.");
      return { text, model: started.model ?? request.model ?? null, ...(request.schema ? { value: parseAnswer(text) } : {}), ...(agent ? { session: threadId } : {}) };
    } finally {
      if (threadId) this.turns.delete(threadId);
      // A kept thread was only needed while its turn ran (the bridge checks it then); it must not pile up with its pictures.
      if (threadId && this.options.keepThreads && !agent) await rpc.call("thread/delete", { threadId }, 10_000).catch(() => {});
      // The workspace is the caller's; only a run's own temporary folder is removed.
      if (!agent) await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }

  async stop() {
    this.stopped = true;
    await this.close();
  }

  private close() {
    if (this.closing) return this.closing;
    clearTimeout(this.idle);
    const child = this.child;
    this.runtime = undefined;
    this.child = undefined;
    this.closing = (child?.stop() ?? Promise.resolve()).finally(() => {
      this.threads = 0;
      this.keepUntil = 0;
      this.closing = undefined;
      this.draining?.resolve();
      this.draining = undefined;
    });
    return this.closing;
  }

  private release() {
    this.active--;
    if (this.active > 0 || this.stopped) return;
    if (this.draining) return void this.close();
    // Discovery alone should not keep a CLI alive between minute-spaced status polls.
    this.idle = setTimeout(() => void this.close(), Math.max(30_000, this.keepUntil - Date.now()));
    this.idle.unref?.();
  }

  private start() {
    if (this.runtime) return this.runtime;
    const starting = this.spawn();
    this.runtime = starting;
    starting.catch(() => { if (this.runtime === starting) this.runtime = undefined; });
    return starting;
  }

  private async spawn() {
    const rpc = new RpcChild("Codex", this.options.bin ?? "codex", [...(this.options.prefixArgs ?? []), "app-server", ...(this.options.extraArgs ?? [])],
      { env: agentEnv(this.options.home ? { CODEX_HOME: this.options.home } : {}, this.options.bin) }, false);
    this.child = rpc;
    rpc.handle({ notify: (method, params) => this.notified(rpc, method, params), request: (method, params) => this.requested(method, params) });
    try {
      // Same registration every Codex client makes; the name tells OpenAI which app is calling.
      await rpc.call("initialize", { clientInfo: { name: "bedrock", title: "Bedrock", version: this.options.version }, capabilities: { experimentalApi: false } });
      rpc.notify("initialized");
      const { config } = await rpc.call<{ config: { mcp_servers?: Record<string, unknown> | null } }>("config/read", { includeLayers: false });
      return { rpc, mcpServers: Object.keys(config.mcp_servers ?? {}) };
    } catch (error) {
      await rpc.stop();
      throw fail("AGENT_UNAVAILABLE", `Codex could not start: ${(error as Error).message}`, "Install the Codex CLI for the daemon user (`npm i -g @openai/codex`) or set AGENTS_CODEX_BIN.");
    }
  }

  private notified(rpc: RpcChild, method: string, params: any) {
    if (method === "$/exit") {
      if (this.child && rpc !== this.child) return;
      this.runtime = undefined;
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
      } else if (turn.profile === "agent" && item.type !== "mcpToolCall") {
        const input = agentItemInput(item);
        turn.emit({ type: "tool", name: item.type, ...(id ? { id } : {}), ...(input ? { input } : {}) });
      } else if (ALLOWED[turn.profile].has(item.type) && item.type !== "mcpToolCall") {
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
    else if (method === "turn/plan/updated" && turn.profile === "agent" && Array.isArray(params.plan)) {
      const steps = params.plan.filter((entry: any) => typeof entry?.step === "string").map((entry: any) => ({ step: entry.step.slice(0, 300), status: planStatus(entry.status) }));
      turn.emit({ type: "plan", steps, ...(typeof params.explanation === "string" && params.explanation.trim() ? { explanation: params.explanation.slice(0, 1000) } : {}) });
    }
    else if (method === "error" && params.willRetry === false) turn.error ??= turnError(params.error?.codexErrorInfo, params.error?.message ?? "unknown error");
    else if (method === "turn/completed") {
      const { status, error } = params.turn ?? {};
      turn.finish(status === "completed" ? turn.error : turn.error ?? turnError(error?.codexErrorInfo, error?.message ?? `turn ${status}`));
    }
  }

  /**
   * Approvals and questions only arise when the model reached for a tool; nobody is there to answer, so the run ends.
   * An agent run never asks for approval (it has full access); anything else it asks for is declined and it goes on.
   */
  private requested(method: string, params: any) {
    const turn = this.turns.get(params?.threadId);
    if (turn?.profile === "agent") return method.includes("requestUserInput") ? { answers: {} } : method.includes("elicitation") ? { action: "decline" } : { decision: "decline" };
    if (turn) void this.runtime?.then(({ rpc }) => this.stopTurn(rpc, params.threadId, turn, violation("codex", method)));
    return { decision: "decline" };
  }

  /** Deletes an agent session. Codex refuses while a fork still refers to it; the caller tries again later. */
  async forget(session: string) {
    try { await this.withServer(rpc => rpc.call("thread/delete", { threadId: session }, 10_000)); }
    catch (error) {
      // A prior delete may have completed before its local confirmation committed.
      // Keep ambiguous failures (including "method not found") for retry.
      const missing = /^Codex: thread ([a-z0-9_-]+) (?:not found|does not exist)\.?$/i.exec((error as Error).message);
      if (missing?.[1] !== session) throw error;
    }
  }

  private stopTurn(rpc: RpcChild, threadId: string, turn: Turn, error: Error) {
    turn.error ??= error;
    if (turn.turnId) rpc.call("turn/interrupt", { threadId, turnId: turn.turnId }).catch(() => {});
    turn.finish(error);
  }
}

/** The end of a tool item this run was allowed: how it went and, for web search, what it did and found. */
function toolDone(item: any, started: Map<string, number>): RunEvent {
  const startedAt = started.get(item.id)!;
  started.delete(item.id);
  const durationMs = typeof item.durationMs === "number" ? item.durationMs
    : typeof item.completedAtMs === "number" ? Math.max(0, item.completedAtMs - startedAt) : Math.max(0, Date.now() - startedAt);
  const exited = item.type === "commandExecution" && typeof item.exitCode === "number" ? item.exitCode : undefined;
  const ok = (item.status === undefined || (item.status === "completed" && !item.error)) && (exited === undefined || exited === 0);
  // A command's output stays behind; only how it ended is told.
  const summary = exited !== undefined && exited !== 0 ? `exit code ${exited}` : !ok ? failureSummary(item.error?.message ?? `${item.type} ${item.status}`) : undefined;
  if (item.type === "webSearch") {
    const input = codexWebInput(item);
    const sources = cleanSources(item.results);
    return { type: "tool_done", id: item.id, ok, durationMs, ...(input ? { input } : {}), ...(sources ? { sources, summary: `${sources.length} result${sources.length === 1 ? "" : "s"}` } : {}), ...(summary ? { summary } : {}) };
  }
  return { type: "tool_done", id: item.id, ok, durationMs, ...(summary ? { summary } : {}) };
}

const sessionGone = () => fail("AGENT_SESSION_GONE", "That agent session no longer exists.", "Start a new session: send the conversation again without `session`.");

/** An agent run's folder: the caller's, and it must already exist. */
export async function workspace(path: string | undefined) {
  if (!path || !path.startsWith("/") || path.includes("\0") || path.split("/").includes("..")) throw fail("INVALID_AGENT_RUN", "An agent run needs a workspace folder.", "Pass `workspace`: an existing directory your pebble owns.");
  const info = await stat(path).catch(() => null);
  if (!info?.isDirectory()) throw fail("INVALID_AGENT_RUN", "The agent workspace does not exist.", "Create the directory before the run.");
  return resolve(path);
}

const planStatus = (status: unknown): PlanStep["status"] => status === "completed" ? "completed" : status === "inProgress" || status === "in_progress" ? "inProgress" : "pending";

/** What an agent's own tool item was given: the command, the file, the helper's task. */
function agentItemInput(item: any): ToolInput | undefined {
  if (item.type === "commandExecution") return commandInput(unwrapCommand(item.command));
  if (item.type === "fileChange") return fileInput(Array.isArray(item.changes) ? item.changes[0]?.path : undefined, "edit");
  if (item.type === "imageView") return fileInput(item.path, "read");
  if (item.type === "collabAgentToolCall" || item.type === "subAgentActivity") {
    const description = typeof item.prompt === "string" ? item.prompt : typeof item.description === "string" ? item.description : undefined;
    return description ? { kind: "agent", description: description.replace(/\s+/g, " ").slice(0, 240) } : undefined;
  }
  return undefined;
}
