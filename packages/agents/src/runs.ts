import { BedrockError, lt, type DetachedContext } from "bedrock";
import * as v from "valibot";
import { Gate } from "./gate";
import { runs } from "./schema";
import { fail, PROVIDERS, type Adapter, type Provider, type ProviderStatus, type RunEvent, type RunRequest } from "./types";

const MINUTE = 60_000;
/** Runs allowed longer than this count as long (see Gate). */
const LONG_MS = 3 * MINUTE;
const KEEP_MS = 30 * 24 * 60 * MINUTE;

const Body = v.object({
  provider: v.optional(v.picklist(PROVIDERS), "codex"),
  prompt: v.pipe(v.string(), v.minLength(1), v.maxLength(2_000_000)),
  profile: v.optional(v.picklist(["text", "web"]), "text"),
  model: v.optional(v.pipe(v.string(), v.maxLength(100))),
  effort: v.optional(v.picklist(["low", "medium", "high", "xhigh"])),
  schema: v.optional(v.record(v.string(), v.unknown())),
  timeoutMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1000), v.maxValue(45 * MINUTE)), 2 * MINUTE),
  actor: v.union([v.object({ email: v.string() }), v.literal("job")]),
});

export type Caps = Record<Provider, number>;

export class Runs {
  private gates: Record<Provider, Gate>;
  private live = new Set<AbortController>();
  private stopping = false;
  private statusCache?: { at: number; value: Promise<Record<Provider, ProviderStatus>> };

  constructor(private adapters: Record<Provider, Adapter>, caps: Caps, private owner?: string) {
    this.gates = { codex: new Gate(caps.codex), claude: new Gate(caps.claude), antigravity: new Gate(caps.antigravity) };
  }

  /** Answers a run request with a stream of JSON lines: text and tool events, then exactly one `done` or `error`. */
  async handle(request: Request, ctx: DetachedContext): Promise<Response> {
    try {
      const parsed = v.safeParse(Body, await request.json().catch(() => null));
      if (!parsed.success) throw fail("INVALID_AGENT_RUN", `The run request is not valid: ${parsed.issues[0].message}`, "Send { prompt, actor, provider?, profile?, model?, effort?, schema?, timeoutMs? }.");
      const { actor, ...run } = parsed.output;
      this.checkOwner(ctx, actor);
      return this.stream(run as RunRequest, ctx.token?.name ?? ctx.user?.email ?? "unknown", ctx, request.signal);
    } catch (error) {
      const known = error instanceof BedrockError ? error : fail("AGENT_FAILED", (error as Error).message, "Check `bedrock logs agents`.");
      const status = known.code === "AGENT_ACTOR_NOT_OWNER" ? 403
        : known.code === "INVALID_AGENT_RUN" ? 400
        : known.code === "AGENTS_NOT_CONFIGURED" || known.code === "AGENT_INTERRUPTED" ? 503 : 500;
      return Response.json({ ok: false, error: known.toJSON() }, { status });
    }
  }

  async status(ctx: DetachedContext) {
    this.checkOwner(ctx);
    if (!this.statusCache || Date.now() - this.statusCache.at > MINUTE) {
      const value = Promise.all(PROVIDERS.map(async name => [name, await this.adapters[name].status()] as const))
        .then(entries => Object.fromEntries(entries) as Record<Provider, ProviderStatus>);
      this.statusCache = { at: Date.now(), value };
    }
    const statuses = await this.statusCache.value;
    return Object.fromEntries(PROVIDERS.map(name => [name, { ...statuses[name], load: this.gates[name].load }]));
  }

  /** Ends every run in flight (callers get AGENT_INTERRUPTED) and stops the agent processes. */
  async stop() {
    this.stopping = true;
    for (const run of this.live) run.abort();
    const deadline = Date.now() + 9000;
    await Promise.all(Object.values(this.adapters).map(adapter => adapter.stop()));
    while (this.live.size && Date.now() < deadline) await Bun.sleep(20);
  }

  private checkOwner(ctx: DetachedContext, actor?: { email: string } | "job") {
    if (this.stopping) throw fail("AGENT_INTERRUPTED", "The provider is stopping.", "Retry after the restart.");
    const owner = this.owner?.trim().toLowerCase();
    if (!owner) throw fail("AGENTS_NOT_CONFIGURED", "No agent owner is configured.", "Set AGENTS_OWNER on the agents pebble and restart it.");
    if (ctx.user?.email?.toLowerCase() !== owner || (actor && actor !== "job" && actor.email.toLowerCase() !== owner)) {
      throw fail("AGENT_ACTOR_NOT_OWNER", "Agent runs use the host owner's AI subscriptions and only run for the owner.", "Sign in as the owner, or hide this feature from other users.");
    }
  }

  private stream(run: RunRequest, caller: string, ctx: DetachedContext, gone: AbortSignal): Response {
    const stop = new AbortController();
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        const send = (event: RunEvent) => {
          if (controller.desiredSize === null) return;
          const bytes = encoder.encode(JSON.stringify(event) + "\n");
          if (bytes.length > controller.desiredSize) {
            controller.error(fail("AGENT_OUTPUT_LIMIT", "The response buffer is full.", "Read events promptly or request a shorter response."));
            stop.abort();
            return;
          }
          controller.enqueue(bytes);
        };
        void this.execute(run, caller, ctx, send, stop, gone).finally(() => { try { controller.close(); } catch { /* already closed */ } });
      },
      cancel: () => stop.abort(),
    }, new ByteLengthQueuingStrategy({ highWaterMark: 8 * 1024 * 1024 }));
    return new Response(body, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
  }

  private async execute(run: RunRequest, caller: string, ctx: DetachedContext, send: (event: RunEvent) => void, stop: AbortController, gone: AbortSignal) {
    const asked = Date.now();
    let began = asked;
    let outcome = "ok";
    let model: string | null = run.model ?? null;
    let timedOut = false;
    const leave = () => stop.abort();
    if (gone.aborted) leave(); else gone.addEventListener("abort", leave, { once: true });
    this.live.add(stop);
    let release: (() => void) | undefined;
    let timer: Timer | undefined;
    try {
      release = await this.gates[run.provider].enter(run.timeoutMs > LONG_MS, stop.signal);
      if (stop.signal.aborted) throw fail("AGENT_CANCELLED", "The run was cancelled.", "Start it again if needed.");
      began = Date.now();
      timer = setTimeout(() => { timedOut = true; stop.abort(); }, run.timeoutMs);
      const result = await this.adapters[run.provider].run(run, send, stop.signal);
      model = result.model;
      send({ type: "done", ...result });
    } catch (error) {
      const known = this.stopping ? fail("AGENT_INTERRUPTED", "The agents provider restarted during the run.", "Retry the run; nothing was saved.")
        : timedOut ? fail("AGENT_TIMEOUT", `The run did not finish in ${Math.round(run.timeoutMs / 1000)} s.`, "Raise timeoutMs or shorten the task.")
        : error instanceof BedrockError ? error : fail("AGENT_FAILED", (error as Error).message, "Check `bedrock logs agents`.");
      outcome = known.code;
      const { code, message, hint } = known;
      send({ type: "error", error: { code, message, hint } });
    } finally {
      clearTimeout(timer);
      this.live.delete(stop);
      gone.removeEventListener("abort", leave);
      release?.();
      const now = Date.now();
      await ctx.write(({ db }) => {
        db.insert(runs).values({ caller, provider: run.provider, profile: run.profile, model, outcome, waitMs: began - asked, runMs: now - began, createdAt: now }).run();
        db.delete(runs).where(lt(runs.createdAt, now - KEEP_MS)).run();
      }).catch(error => console.error("[agents] could not record run", error));
    }
  }
}
