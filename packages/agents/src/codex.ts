import { mkdtemp, rm } from "node:fs/promises";
import { lstatSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { agentEnv } from "./proc";
import { RpcChild } from "./rpc";
import { fail, parseAnswer, violation, type Adapter, type Profile, type ProviderStatus, type RunEvent, type RunRequest, type RunResult } from "./types";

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
const ALLOWED: Record<Profile, Set<string>> = { text: new Set(), web: new Set(["webSearch"]) };

// The app-server keeps about 0.6 MB per finished thread (measured 2026-12-05), so it is replaced now and then.
const RECYCLE_AFTER_THREADS = 200;
const IDLE_STOP_MS = 10 * 60_000;

type Turn = { emit(event: RunEvent): void; profile: Profile; text: string; error?: Error; turnId?: string; finish(error?: Error): void };

export function threadConfig(profile: Profile, mcpServers: string[]) {
  return {
    project_doc_max_bytes: 0,
    web_search: profile === "web" ? "live" : "disabled",
    features: Object.fromEntries(DISABLED_FEATURES.map(name => [name, false])),
    // The login's own MCP servers belong to the person, not to pebble runs.
    mcp_servers: Object.fromEntries(mcpServers.map(name => [name, { enabled: false }])),
  };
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

  constructor(private options: { bin?: string; prefixArgs?: string[]; home?: string; extraArgs?: string[]; version: string; recycleAfter?: number }) {}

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
    } finally { this.release(); }
  }

  private async runThread(rpc: RpcChild, mcpServers: string[], request: RunRequest, emit: (event: RunEvent) => void, signal: AbortSignal): Promise<RunResult> {
    const cwd = await mkdtemp(join(tmpdir(), "bedrock-agent-"));
    let threadId: string | undefined;
    try {
      if (signal.aborted) throw cancelled();
      this.checkHome();
      const started = await untilReady(rpc.call<{ thread: { id: string }; model?: string }>("thread/start", {
        baseInstructions: "You are Codex responding to a single request from Bedrock.",
        developerInstructions: "Answer the supplied prompt directly. Do not ask for user input.",
        cwd, ephemeral: true, approvalPolicy: "never", sandbox: "read-only", config: threadConfig(request.profile, mcpServers),
        ...(request.model ? { model: request.model } : {}),
      }), signal);
      if (signal.aborted) throw cancelled();
      threadId = started.thread.id;
      const done = new Promise<void>((resolve, reject) => {
        this.turns.set(threadId!, { emit, profile: request.profile, text: "", finish: error => error ? reject(error) : resolve() });
      });
      const turn = this.turns.get(threadId)!;
      const interrupt = () => this.stopTurn(rpc, threadId!, turn, cancelled());
      signal.addEventListener("abort", interrupt, { once: true });
      try {
        const starting = rpc.call<{ turn: { id: string } }>("turn/start", {
          threadId, input: [{ type: "text", text: request.prompt, text_elements: [] }],
          ...(request.effort ? { effort: request.effort } : {}), ...(request.schema ? { outputSchema: request.schema } : {}),
        });
        // An early cancellation must still interrupt the turn when its id eventually arrives.
        const ready = starting.then(({ turn: begun }) => {
          turn.turnId = begun.id;
          if (turn.error || signal.aborted) rpc.call("turn/interrupt", { threadId, turnId: turn.turnId }).catch(() => {});
        });
        await Promise.all([ready, done]);
      } finally { signal.removeEventListener("abort", interrupt); }
      if (!turn.text.trim()) throw fail("AGENT_FAILED", "Codex returned an empty answer.", "Retry the run.");
      return { text: turn.text, model: started.model ?? request.model ?? null, ...(request.schema ? { value: parseAnswer(turn.text) } : {}) };
    } finally {
      if (threadId) this.turns.delete(threadId);
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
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
    this.idle = setTimeout(() => void this.close(), IDLE_STOP_MS);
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
    if (method === "item/agentMessage/delta") turn.emit({ type: "text", text: params.delta });
    else if (method === "item/started" && TOOL_ITEMS.has(params.item?.type)) {
      if (ALLOWED[turn.profile].has(params.item.type)) turn.emit({ type: "tool", name: params.item.type });
      else this.stopTurn(rpc, params.threadId, turn, violation("codex", params.item.type));
    } else if (method === "item/completed" && params.item?.type === "agentMessage") turn.text = params.item.text ?? turn.text;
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
}
