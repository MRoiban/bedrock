import { BedrockError, lt, type DetachedContext } from "bedrock";
import * as v from "valibot";
import { Gate } from "./gate";
import { runs } from "./schema";
import { remember, resume, sweepSessions } from "./sessions";
import { CodexRoutes, WEB_PREFIX, workspace as checkWorkspace } from "./codex";
import { fail, IMAGE_MIMES, PROVIDERS, type Adapter, type ModelInfo, type Provider, type ProviderStatus, type RunAnswers, type RunEvent, type RunQuestion, type RunRequest } from "./types";

const MINUTE = 60_000;
/** Runs allowed longer than this count as long (see Gate). */
const LONG_MS = 3 * MINUTE;
const KEEP_MS = 30 * 24 * 60 * MINUTE;
/** Base64 characters: 20 MB of picture per image and 50 MB per run, before encoding. */
const IMAGE_CHARS = Math.ceil(20_000_000 / 3) * 4;
const IMAGES_CHARS = Math.ceil(50_000_000 / 3) * 4;
const MAX_IMAGES = 16;
/** How long an agent waits for the person to answer its question before it goes on alone. */
const QUESTION_MS = 10 * MINUTE;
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
  profile: v.optional(v.picklist(["text", "web", "agent"]), "text"),
  workspace: v.optional(v.pipe(v.string(), v.maxLength(1024), v.check(path => path.startsWith("/") && !path.split("/").includes(".."), "The workspace must be an absolute path."))),
  web: v.optional(v.boolean()),
  session: v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,128}$/, "A session is an id from an earlier run."))),
  model: v.optional(v.pipe(v.string(), v.maxLength(100))),
  /** Any level name: which ones a model accepts comes from the vendor's model list (see `effortFor`), not from a list here. */
  effort: v.optional(v.pipe(v.string(), v.regex(/^[a-z][a-z0-9_-]{0,31}$/, "Effort must be a level name such as low or high."))),
  schema: v.optional(v.record(v.string(), v.unknown())),
  timeoutMs: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1000), v.maxValue(45 * MINUTE)), 2 * MINUTE),
  actor: v.union([v.object({ email: v.string() }), v.literal("job")]),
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

const Answer = v.object({
  question: v.pipe(v.string(), v.maxLength(64)),
  answers: v.pipe(v.record(v.pipe(v.string(), v.maxLength(64)), v.pipe(v.array(v.pipe(v.string(), v.maxLength(4000))), v.maxLength(16))), v.check(answers => Object.keys(answers).length <= 16, "At most 16 answers.")),
});

export type Caps = Record<Provider, number>;

export class Runs {
  private gates: Record<Provider, Gate>;
  private live = new Set<AbortController>();
  private stopping = false;
  private listed: Partial<Record<Provider | "codexWeb", { until: number; value: Promise<ModelInfo[]> }>> = {};
  private statusCache: Partial<Record<Provider, { at: number; value: Promise<ProviderStatus> }>> = {};

  /** Questions agents are waiting on, by id, with the caller allowed to answer them. */
  private questions = new Map<string, { caller: string; resolve(answers: RunAnswers | null): void }>();
  private agentCallers: Set<string>;

  /** How often an open run's stream sends a blank line (callers skip blank lines). */
  keepAliveMs = 20_000;

  constructor(private adapters: Record<Provider, Adapter>, caps: Caps, private owner?: string, private effortWaitMs = EFFORT_WAIT_MS, agentCallers = "") {
    this.agentCallers = new Set(agentCallers.split(",").map(name => name.trim()).filter(Boolean));
    this.gates = { codex: new Gate(caps.codex), claude: new Gate(caps.claude), antigravity: new Gate(caps.antigravity) };
  }

  /** Answers a run request with a stream of JSON lines: text and tool events, then exactly one `done` or `error`. */
  async handle(request: Request, ctx: DetachedContext): Promise<Response> {
    try {
      this.checkOwner(ctx);
      const parsed = v.safeParse(Body, await request.json().catch(() => null));
      if (!parsed.success) throw fail("INVALID_AGENT_RUN", `The run request is not valid: ${parsed.issues[0].message}`, "Send { prompt, provider?, profile?, model?, effort?, schema?, timeoutMs?, actor, images?, reasoning? }.");
      const { actor, images, mcpServers, workspace, web, session, ...rest } = parsed.output;
      this.checkOwner(ctx, actor);
      const caller = ctx.token?.name ?? ctx.user?.email ?? "unknown";
      if (rest.profile === "agent" && !this.agentCallers.has(caller)) {
        throw fail("AGENT_PROFILE_FORBIDDEN", "The agent profile gives a model an unsandboxed shell on this host; this caller may not use it.", "The owner can list the calling token's name in the agents secret AGENTS_AGENT_CALLERS.");
      }
      if (rest.profile !== "agent" && (workspace || session || web !== undefined)) {
        throw fail("INVALID_AGENT_RUN", "`workspace`, `session` and `web` belong to the agent profile.", 'Send profile "agent", or leave them out.');
      }
      if (request.signal.aborted) throw fail("AGENT_CANCELLED", "The caller disconnected.", "Start a new run if needed.");
      const folder = rest.profile === "agent" ? await checkWorkspace(workspace) : undefined;
      if (session && folder && request.signal.aborted) throw fail("AGENT_CANCELLED", "The caller disconnected.", "Start a new run if needed.");
      if (session && folder) rest.model = await resume(ctx, session, caller, rest.provider, folder, rest.model) ?? undefined;
      const { effort: asked, ...plain } = rest;
      const effort = asked === undefined ? undefined : await this.effortFor(rest.provider, rest.model, asked, request.signal);
      const run = {
        ...plain,
        ...(effort ? { effort } : {}),
        ...(images?.length ? { images } : {}),
        ...(mcpServers && Object.keys(mcpServers).length ? { mcpServers } : {}),
        ...(folder ? { workspace: folder } : {}), ...(web !== undefined ? { web } : {}), ...(session ? { session } : {}),
      };
      this.checkOwner(ctx, actor);
      return this.stream(run as RunRequest, caller, ctx, request.signal);
    } catch (error) {
      const known = error instanceof BedrockError ? error : fail("AGENT_FAILED", (error as Error).message, "Check `bedrock logs agents`.");
      const status = known.code === "AGENT_ACTOR_NOT_OWNER" || known.code === "AGENT_PROFILE_FORBIDDEN" ? 403 : known.code === "INVALID_AGENT_RUN" || known.code === "AGENT_EFFORT_UNSUPPORTED" ? 400
        : known.code === "AGENT_SESSION_GONE" ? 404 : known.code === "AGENT_CANCELLED" ? 499
        : known.code === "AGENTS_NOT_CONFIGURED" || known.code === "AGENT_INTERRUPTED" ? 503 : 500;
      return Response.json({ ok: false, error: known.toJSON() }, { status });
    }
  }

  async status(ctx: DetachedContext) {
    this.checkOwner(ctx);
    const entries = await Promise.all(PROVIDERS.map(async name => {
      let cached = this.statusCache[name];
      if (!cached || Date.now() - cached.at > MINUTE) {
        cached = this.statusCache[name] = { at: Date.now(), value: this.adapters[name].status() };
      }
      const status = await cached.value.catch(error => {
        if (this.statusCache[name] === cached) delete this.statusCache[name];
        throw error;
      });
      if (status.reason === "Codex is restarting." && this.statusCache[name] === cached) delete this.statusCache[name];
      return [name, { ...status, load: this.gates[name].load }] as const;
    }));
    return Object.fromEntries(entries);
  }

  /** The models each vendor offers, kept for ten minutes. A vendor that cannot list them offers none. */
  async models(ctx: DetachedContext) {
    this.checkOwner(ctx);
    const web = this.adapters.codex instanceof CodexRoutes ? this.list("codexWeb") : undefined;
    const lists = await Promise.all(PROVIDERS.map(async name => [name, await this.list(name)] as const));
    const result = Object.fromEntries(lists) as Record<Provider, ModelInfo[]>;
    if (web) result.codex = [...result.codex, ...await web];
    return result;
  }

  /**
   * One vendor's models. Callers at the same moment share one request to the vendor. A vendor whose listing fails
   * is asked again after a minute, not on every call: listing can mean starting its CLI.
   */
  private list(name: Provider | "codexWeb"): Promise<ModelInfo[]> {
    const kept = this.listed[name];
    if (kept && Date.now() < kept.until) return kept.value;
    const entry = { until: Date.now() + MODELS_KEEP_MS, value: Promise.resolve([] as ModelInfo[]) };
    const codex = this.adapters.codex;
    const listed = name === "codexWeb" ? (codex instanceof CodexRoutes ? codex.webModels() : Promise.resolve([]))
      : name === "codex" && codex instanceof CodexRoutes ? codex.mainModels() : this.adapters[name].models();
    entry.value = listed.then(models => {
      if (!models.length) entry.until = Date.now() + MODELS_RETRY_MS;
      return models;
    }).catch(error => {
      if (error instanceof BedrockError && error.code === "AGENT_INTERRUPTED") {
        if (this.listed[name] === entry) delete this.listed[name];
        return [];
      }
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
  private async effortFor(provider: Provider, named: string | undefined, effort: string, signal: AbortSignal): Promise<string | undefined> {
    const source = provider === "codex" && this.adapters.codex instanceof CodexRoutes && named?.startsWith(WEB_PREFIX) ? "codexWeb" : provider;
    const cancelled = () => fail("AGENT_CANCELLED", "The caller disconnected.", "Start a new run if needed.");
    if (signal.aborted) throw cancelled();
    const timeout = Promise.withResolvers<ModelInfo[]>();
    const abandon = () => timeout.reject(cancelled());
    signal.addEventListener("abort", abandon, { once: true });
    const waiting = setTimeout(() => timeout.resolve([]), this.effortWaitMs);
    let models: ModelInfo[];
    try { models = await Promise.race([this.list(source), timeout.promise]); }
    finally { clearTimeout(waiting); signal.removeEventListener("abort", abandon); }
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

  /** Sends the agent's questions to the caller and waits for `answer`, the run's end, or QUESTION_MS. */
  private ask(questions: RunQuestion[], caller: string, send: (event: RunEvent) => void, signal: AbortSignal): Promise<RunAnswers | null> {
    if (signal.aborted) return Promise.resolve(null);
    const id = crypto.randomUUID();
    return new Promise(resolve => {
      const finish = (answers: RunAnswers | null) => { clearTimeout(timer); signal.removeEventListener("abort", gone); this.questions.delete(id); resolve(answers); };
      const gone = () => finish(null);
      const timer = setTimeout(gone, QUESTION_MS);
      signal.addEventListener("abort", gone, { once: true });
      this.questions.set(id, { caller, resolve: finish });
      send({ type: "question", id, questions });
    });
  }

  /** Answers a question an agent run is waiting on. Only the caller that started the run may answer. */
  async answer(request: Request, ctx: DetachedContext): Promise<Response> {
    this.checkOwner(ctx);
    const parsed = v.safeParse(Answer, await request.json().catch(() => null));
    if (!parsed.success) return Response.json({ ok: false, error: fail("INVALID_AGENT_ANSWER", `The answer is not valid: ${parsed.issues[0].message}`, "Send { question, answers: { <question id>: [labels or text] } }.").toJSON() }, { status: 400 });
    const waiting = this.questions.get(parsed.output.question);
    const caller = ctx.token?.name ?? ctx.user?.email ?? "unknown";
    if (!waiting || waiting.caller !== caller) return Response.json({ ok: false, error: fail("AGENT_QUESTION_GONE", "No run is waiting on that question.", "The run ended or already went on without an answer.").toJSON() }, { status: 404 });
    waiting.resolve(parsed.output.answers);
    return Response.json({ ok: true, value: null });
  }

  sweep(ctx: Pick<DetachedContext, "read" | "write">, now = Date.now()) {
    return sweepSessions(ctx, this.adapters, () => this.stopping, now);
  }

  private stream(run: RunRequest, caller: string, ctx: DetachedContext, gone: AbortSignal): Response {
    const stop = new AbortController();
    let keepAlive: Timer | undefined;
    let finished = false;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        const overflow = fail("AGENT_OUTPUT_LIMIT", "The response buffer is full.", "Read events promptly or request a shorter response.");
        const last = encoder.encode(JSON.stringify({ type: "error", error: overflow.toJSON() }) + "\n");
        const write = (text: string, terminal = false) => {
          if (finished || gone.aborted || controller.desiredSize === null) return;
          const bytes = encoder.encode(text);
          if (bytes.length + (terminal ? 0 : last.length) > controller.desiredSize) {
            finished = true;
            controller.enqueue(last);
            stop.abort(overflow);
            return;
          }
          finished = terminal;
          controller.enqueue(bytes);
        };
        const send = (event: RunEvent) => write(JSON.stringify(event) + "\n", event.type === "done" || event.type === "error");
        // A run can be silent for minutes (waiting for a slot, for the person's answer, for a long command); a blank
        // line now and then keeps the connection from timing out on the way (Bun's fetch gives up after 5 idle minutes).
        keepAlive = setInterval(() => write("\n"), this.keepAliveMs);
        void this.execute(run, caller, ctx, send, stop, gone).finally(() => { clearInterval(keepAlive); try { controller.close(); } catch { /* already closed */ } });
      },
      cancel: () => { finished = true; clearInterval(keepAlive); stop.abort(); },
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
    let recording: Promise<void> | undefined;
    let release: (() => void) | undefined;
    let timer: Timer | undefined;
    try {
      release = await this.gates[run.provider].enter(run.timeoutMs > LONG_MS, stop.signal);
      if (stop.signal.aborted) throw fail("AGENT_CANCELLED", "The run was cancelled.", "Start it again if needed.");
      began = Date.now();
      timer = setTimeout(() => { timedOut = true; stop.abort(); }, run.timeoutMs);
      const sent = (event: RunEvent) => {
        if (event.type === "session") recording = remember(ctx, event.id, run, caller);
        send(event);
      };
      const result = await this.adapters[run.provider].run(run, sent, stop.signal, { ask: questions => this.ask(questions, caller, sent, stop.signal) });
      model = result.model;
      if (result.session && !recording) recording = remember(ctx, result.session, run, caller);
      await recording;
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
      if (stop.signal.reason instanceof BedrockError) outcome = stop.signal.reason.code;
      stop.abort();
      await recording;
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
