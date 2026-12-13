import { exited, killTree, launch, readJsonLines, type Child } from "./proc";
import { fail } from "./types";

type Message = { id?: number | string; method?: string; params?: any; result?: any; error?: { code?: number; message?: string } };
export type RpcHandlers = {
  /** A notification from the agent. */
  notify(method: string, params: any): void;
  /** A request from the agent (approvals and the like). The returned value is sent as the result. */
  request(method: string, params: any): unknown;
};

/**
 * JSON-RPC over a child's stdio, one JSON value per line. Codex's app-server and ACP agents both speak it;
 * ACP wants the `jsonrpc` member, Codex leaves it out.
 */
export class RpcChild {
  readonly child: Child;
  private next = 0;
  private pending = new Map<number, { resolve(value: any): void; reject(error: Error): void; timer: Timer }>();
  private handlers: RpcHandlers = { notify() {}, request: () => ({}) };
  dead = false;

  constructor(private name: string, command: string, args: string[], options: { cwd?: string; env: Record<string, string> }, private tagged: boolean) {
    this.child = launch(command, args, options);
    readJsonLines(this.child.stdout, message => this.receive(message), () => this.retire());
    this.child.stderr.resume(); // drained and dropped: it can carry credentials
    this.child.on("error", () => this.died());
    this.child.stdin.on("error", () => this.retire());
    this.child.once("exit", () => {
      killTree(this.child);
      this.died();
    });
  }

  handle(handlers: RpcHandlers) { this.handlers = handlers; }

  call<T = any>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    if (this.dead) return Promise.reject(this.gone());
    const id = ++this.next;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(fail("AGENT_UNAVAILABLE", `${this.name} did not answer ${method}.`, "Retry after the agent runtime restarts."));
        this.retire();
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params?: unknown) { this.send(params === undefined ? { method } : { method, params }); }

  private retire() {
    this.died();
    killTree(this.child);
  }

  async stop() {
    if (!this.child.pid || this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.child.stdin.end();
    killTree(this.child, "SIGTERM");
    const timer = setTimeout(() => killTree(this.child), 3000);
    try { await exited(this.child); } finally { clearTimeout(timer); }
  }

  private send(message: object) {
    if (this.dead) return;
    this.child.stdin.write(JSON.stringify(this.tagged ? { jsonrpc: "2.0", ...message } : message) + "\n");
  }

  private receive(message: Message) {
    if (message.method === undefined) {
      const waiting = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
      if (!waiting) return;
      this.pending.delete(message.id as number);
      clearTimeout(waiting.timer);
      if (message.error) waiting.reject(Object.assign(fail("AGENT_FAILED", `${this.name}: ${message.error.message ?? "request failed"}`, "Check `bedrock logs agents` and the provider's sign-in."), { rpcCode: message.error.code }));
      else waiting.resolve(message.result);
    } else if (message.id !== undefined) {
      let result: unknown = {};
      try { result = this.handlers.request(message.method, message.params); } catch { /* answer with {} */ }
      this.send({ id: message.id, result });
    } else this.handlers.notify(message.method, message.params ?? {});
  }

  private gone() { return fail("AGENT_UNAVAILABLE", `${this.name} is not running.`, "Retry; it starts again on the next run."); }

  private died() {
    if (this.dead) return;
    this.dead = true;
    for (const waiting of this.pending.values()) { clearTimeout(waiting.timer); waiting.reject(this.gone()); }
    this.pending.clear();
    this.handlers.notify("$/exit", {});
  }
}
