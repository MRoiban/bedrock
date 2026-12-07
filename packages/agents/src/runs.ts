import { BedrockError, lt, type DetachedContext } from "bedrock";
import * as v from "valibot";
import { Gate } from "./gate";
import { runs } from "./schema";
import { fail, IMAGE_MIMES, PROVIDERS, type Adapter, type ModelInfo, type Provider, type ProviderStatus, type RunEvent, type RunRequest } from "./types";

const MINUTE = 60_000;
/** Runs allowed longer than this count as long (see Gate). */
const LONG_MS = 3 * MINUTE;
const KEEP_MS = 30 * 24 * 60 * MINUTE;
/** Base64 characters: 20 MB of picture per image and 50 MB per run, before encoding. */
const IMAGE_CHARS = Math.ceil(20_000_000 / 3) * 4;
const IMAGES_CHARS = Math.ceil(50_000_000 / 3) * 4;
const MAX_IMAGES = 16;
const MAX_MCP_SERVERS = 4;
const MCP_NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function isAllowedMcpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") return true;
    return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch { return false; }
}

const McpServer = v.object({
  url: v.pipe(v.string(), v.maxLength(2048), v.check(isAllowedMcpUrl, "MCP server URL must use https:// or loopback http://.")),
  headers: v.optional(v.pipe(
    v.record(v.pipe(v.string(), v.minLength(1), v.maxLength(128)), v.pipe(v.string(), v.maxLength(4096))),
    v.check(headers => Object.keys(headers).length <= 16, "At most 16 MCP headers per server."),
  )),
});
/** How long a model list is kept, and how soon a vendor whose listing failed is asked again. */
const MODELS_KEEP_MS = 10 * MINUTE;
const MODELS_RETRY_MS = MINUTE;
/** A run waits this long for its vendor's model list before it goes ahead unchecked. */
const EFFORT_WAIT_MS = 5000;

const Body = v.object({
  provider: v.optional(v.picklist(PROVIDERS), "codex"),
  prompt: v.pipe(v.string(), v.minLength(1), v.maxLength(2_000_000)),
  profile: v.optional(v.picklist(["text", "web"]), "text"),
  model: v.optional(v.pipe(v.string(), v.maxLength(100))),
  /** Any level name: which ones a model accepts comes from the vendor's model list (see `effortFor`), not from a list here. */
  effort: v.optional(v.pipe(v.string(), v.regex(/^[a-z][a-z0-9_-]{0,31}$/, "Effort must be a level name such as low or high."))),
  schema: v.optional(v.record(v.string(), v.unknown())),
  timeoutMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1000), v.maxValue(45 * MINUTE)), 2 * MINUTE),
  /** The person whose action started the run, or null for a job. */
  actor: v.optional(v.nullable(v.object({ email: v.string() })), null),
  reasoning: v.optional(v.boolean()),
  images: v.optional(v.pipe(
    v.array(v.object({ mime: v.picklist(IMAGE_MIMES), data: v.pipe(v.string(), v.minLength(1), v.maxLength(IMAGE_CHARS), v.regex(/^[A-Za-z0-9+/]+={0,2}$/, "Image data must be base64 without a data: prefix.")) })),
    v.maxLength(MAX_IMAGES, `A run takes at most ${MAX_IMAGES} images.`),
    v.check(images => images.reduce((sum, image) => sum + image.data.length, 0) <= IMAGES_CHARS, "The images of one run may total at most 50 MB."),
  )),
  mcpServers: v.optional(v.pipe(
    v.record(v.pipe(v.string(), v.regex(MCP_NAME, "MCP server name must be alphanumeric, hyphen or underscore.")), McpServer),
    v.check(servers => Object.keys(servers).length <= MAX_MCP_SERVERS, `At most ${MAX_MCP_SERVERS} MCP servers per run.`),
  )),
});

export type Caps = Record<Provider, number>;

export class Runs {
  private gates: Record<Provider, Gate>;
  private live = new Set<AbortController>();
  private stopping = false;
  private listed: Partial<Record<Provider, { until: number; value: Promise<ModelInfo[]> }>> = {};
  private statusCache?: { at: number; value: Promise<Record<Provider, ProviderStatus & { load: Gate["load"] }>> };

  constructor(private adapters: Record<Provider, Adapter>, caps: Caps, private owner?: string, private effortWaitMs = EFFORT_WAIT_MS) {
    this.gates = { codex: new Gate(caps.codex), claude: new Gate(caps.claude), antigravity: new Gate(caps.antigravity) };
  }

  /** Answers a run request with a stream of JSON lines: text and tool events, then exactly one `done` or `error`. */
  async handle(request: Request, ctx: DetachedContext): Promise<Response> {
    try {
      const parsed = v.safeParse(Body, await request.json().catch(() => null));
      if (!parsed.success) throw fail("INVALID_AGENT_RUN", `The run request is not valid: ${parsed.issues[0].message}`, "Send { prompt, provider?, profile?, model?, effort?, schema?, timeoutMs?, actor?, images?, reasoning? }.");
      const { actor, images, mcpServers, ...rest } = parsed.output;
      this.checkActor(ctx, actor);
      const { effort: asked, ...plain } = rest;
      const effort = asked === undefined ? undefined : await this.effortFor(rest.provider, rest.model, asked);
      const run = {
        ...plain,
        ...(effort ? { effort } : {}),
        ...(images?.length ? { images } : {}),
        ...(mcpServers && Object.keys(mcpServers).length ? { mcpServers } : {}),
      };
      return this.stream(run as RunRequest, ctx.token?.name ?? ctx.user?.email ?? "unknown", ctx, request.signal);
    } catch (error) {
      const known = error instanceof BedrockError ? error : fail("AGENT_FAILED", (error as Error).message, "Check `bedrock logs agents`.");
      const status = known.code === "AGENT_ACTOR_NOT_OWNER" ? 403 : known.code === "INVALID_AGENT_RUN" || known.code === "AGENT_EFFORT_UNSUPPORTED" ? 400 : 500;
      return Response.json({ ok: false, error: known.toJSON() }, { status });
    }
  }

  status() {
    if (!this.statusCache || Date.now() - this.statusCache.at > MINUTE) {
      const value = Promise.all(PROVIDERS.map(async name => [name, { ...await this.adapters[name].status(), load: this.gates[name].load }] as const))
        .then(entries => Object.fromEntries(entries) as Record<Provider, ProviderStatus & { load: Gate["load"] }>);
      this.statusCache = { at: Date.now(), value };
    }
    return this.statusCache.value;
  }

  /** The models each vendor offers, kept for ten minutes. A vendor that cannot list them offers none. */
  async models() {
    const lists = await Promise.all(PROVIDERS.map(async name => [name, await this.list(name)] as const));
    return Object.fromEntries(lists) as Record<Provider, ModelInfo[]>;
  }

  /**
   * One vendor's models. Callers at the same moment share one request to the vendor. A vendor whose listing fails
   * is asked again after a minute, not on every call: listing can mean starting its CLI.
   */
  private list(name: Provider): Promise<ModelInfo[]> {
    const kept = this.listed[name];
    if (kept && Date.now() < kept.until) return kept.value;
    const entry = { until: Date.now() + MODELS_KEEP_MS, value: Promise.resolve([] as ModelInfo[]) };
    entry.value = this.adapters[name].models().catch(error => {
      console.error(`[agents] could not list ${name} models`, (error as Error).message);
      entry.until = Date.now() + MODELS_RETRY_MS;
      return [];
    });
    this.listed[name] = entry;
    return entry.value;
  }

  /**
   * The effort to give the vendor, judged by the vendor's own model list:
   * - the model lists the level: it is passed on;
   * - the model lists other levels: the run is refused, naming them;
   * - the model has no effort setting: the run goes ahead without one, as there is nothing to set;
   * - the list does not name the model (a full id, a hidden model): the level must be one the vendor lists for some model;
   * - the vendor cannot list its models, or takes too long: the level is passed on and the vendor decides.
   * A run that names no model is judged by the vendor's default model.
   */
  private async effortFor(provider: Provider, named: string | undefined, effort: string): Promise<string | undefined> {
    let waiting: Timer | undefined;
    const models = await Promise.race([this.list(provider), new Promise<ModelInfo[]>(resolve => { waiting = setTimeout(() => resolve([]), this.effortWaitMs); })]);
    clearTimeout(waiting);
    if (models.length === 0) return effort;
    const model = models.find(entry => named ? entry.id === named : entry.default);
    const accepted = model ? model.efforts : [...new Set(models.flatMap(entry => entry.efforts))];
    if (accepted.includes(effort)) return effort;
    if (accepted.length === 0) return model ? undefined : effort;
    const subject = model ? `${model.name} (${model.id})` : `The ${provider} model ${named ?? "used by default"}`;
    throw fail("AGENT_EFFORT_UNSUPPORTED", `${subject} does not accept the effort "${effort}". It accepts: ${accepted.join(", ")}.`, "Send one of the efforts that agents.models() lists for the model, or leave effort out.");
  }

  /** Ends every run in flight (callers get AGENT_INTERRUPTED) and stops the agent processes. */
  async stop() {
    this.stopping = true;
    for (const run of this.live) run.abort();
    for (let i = 0; i < 100 && this.live.size > 0; i++) await Bun.sleep(20);
    await Promise.all(Object.values(this.adapters).map(adapter => adapter.stop()));
  }

  /**
   * The vendors' subscription terms let a plan answer its owner's requests, not other people's. The owner is
   * the AGENTS_OWNER email; without it, whoever minted the calling token. Both the token's user and the person
   * who started the run must be the owner. Jobs (no actor) act for the token's user.
   */
  private checkActor(ctx: DetachedContext, actor: { email: string } | null) {
    const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
    const owner = this.owner ?? ctx.user?.email;
    if (!same(ctx.user?.email, owner) || (actor && !same(actor.email, owner))) {
      throw fail("AGENT_ACTOR_NOT_OWNER", "Agent runs use the host owner's AI subscriptions and only run for the owner.", "Sign in as the owner, or hide this feature from other users.");
    }
  }

  private stream(run: RunRequest, caller: string, ctx: DetachedContext, gone: AbortSignal): Response {
    const stop = new AbortController();
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        const send = (event: RunEvent) => { try { controller.enqueue(encoder.encode(JSON.stringify(event) + "\n")); } catch { /* reader left */ } };
        void this.execute(run, caller, ctx, send, stop, gone).finally(() => { try { controller.close(); } catch { /* already closed */ } });
      },
      cancel: () => stop.abort(),
    });
    return new Response(body, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
  }

  private async execute(run: RunRequest, caller: string, ctx: DetachedContext, send: (event: RunEvent) => void, stop: AbortController, gone: AbortSignal) {
    const asked = Date.now();
    let began = asked;
    let outcome = "ok";
    let model: string | null = run.model ?? null;
    let timedOut = false;
    const leave = () => stop.abort();
    gone.addEventListener("abort", leave, { once: true });
    this.live.add(stop);
    let release: (() => void) | undefined;
    let timer: Timer | undefined;
    try {
      release = await this.gates[run.provider].enter(run.timeoutMs > LONG_MS, stop.signal);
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
