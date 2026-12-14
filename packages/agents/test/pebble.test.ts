import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mutation } from "bedrock";
import { startPebble } from "bedrock/server";
import { agents } from "bedrock/agents";
import { createPebble } from "../pebble";
import { Gate } from "../src/gate";
import { Runs } from "../src/runs";
import { fail, type Adapter, type RunEvent } from "../src/types";

const owner = { id: "owner", email: "owner@example.test", name: "Owner" };
let home = "";
let runtime: Awaited<ReturnType<typeof startPebble>>;
let token = "";
const active = { now: 0, peak: 0 };

/** Answers from the prompt: "slow" waits until cancelled, "boom" fails, anything else echoes. */
const fake: Adapter = {
  status: async () => ({ available: true, account: "owner@example.test" }),
  stop: async () => {},
  models: async () => [{ id: "m", name: "M", efforts: ["low"], images: true, default: true }],
  async run(request, emit, signal, hooks) {
    active.peak = Math.max(active.peak, ++active.now);
    try {
      if (request.profile === "agent") {
        emit({ type: "session", id: `s-${request.session ?? "new"}` });
        if (request.prompt === "ask") return { text: JSON.stringify(await hooks?.ask?.([{ id: "q1", question: "Units?", options: [{ label: "Metric" }] }])), model: "m", session: "s-new" };
        return { text: `${request.workspace}:${request.web}:${request.session ?? ""}`, model: "m", session: `s-${request.session ?? "new"}` };
      }
      if (request.prompt === "boom") throw fail("AGENT_RATE_LIMITED", "Limit reached.", "Wait.");
      if (request.prompt.startsWith("slow")) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(fail("AGENT_CANCELLED", "Cancelled.", "Retry."))));
      if (request.prompt.startsWith("brief")) await Bun.sleep(150);
      if (request.prompt === "look") { emit({ type: "reasoning", text: "hm" }); return { text: (request.images ?? []).map(image => `${image.mime}:${image.data}`).join("|") || "none", model: "m" }; }
      emit({ type: "text", text: "he" });
      return { text: `${request.provider}:${request.profile}:${request.prompt}`, model: request.model ?? "m", ...(request.schema ? { value: { ok: true } } : {}) };
    } finally { active.now--; }
  },
};

const keys = ["BEDROCK_HOME", "BEDROCK_IDENTITY_SECRET", "BEDROCK_CREATORS", "BEDROCK_API_URL", "AGENTS_AGENT_CALLERS", "AGENTS_OWNER", "AGENTS_TOKEN", "AGENTS_URL"];
const saved = new Map(keys.map(key => [key, process.env[key]]));

beforeAll(async () => {
  delete process.env.BEDROCK_API_URL;
  home = await mkdtemp(join(tmpdir(), "agents-test-"));
  process.env.BEDROCK_HOME = home;
  process.env.BEDROCK_IDENTITY_SECRET = "test-secret";
  process.env.BEDROCK_CREATORS = JSON.stringify([owner.email]);
  process.env.AGENTS_OWNER = owner.email;
  process.env.AGENTS_AGENT_CALLERS = "typewriter, einstein";
  const pebble = createPebble({ codex: fake, claude: fake }, { codex: 2 });
  runtime = await startPebble({ dir: join(import.meta.dir, ".."), dataDir: join(home, "data"), port: 0,
    pebble: { ...pebble, mutations: {
      key: mutation(ctx => ctx.tokens.create({ name: "typewriter", permissions: ["profile:caller"] })),
      other: mutation(ctx => ctx.tokens.create({ name: "notes", permissions: ["profile:caller"] })),
    } } });
  token = ((await runtime.execute("mutation", "key", undefined, new Request(runtime.server.url), { user: owner })).value as { token: string }).token;
  process.env.AGENTS_URL = String(runtime.server.url);
  process.env.AGENTS_TOKEN = token;
});
afterAll(async () => {
  await runtime.stop();
  await rm(home, { recursive: true, force: true });
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const post = (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${token}` }) =>
  fetch(new URL("/v1/runs", runtime.server.url), { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const lines = async (response: Response) => (await response.text()).split("\n").filter(line => line.trim()).map(line => JSON.parse(line) as RunEvent);
const code = (promise: Promise<unknown>) => promise.then(() => "ok", error => (error as { code: string }).code);

test("a caller's run streams events and ends with one result", async () => {
  const response = await post({ prompt: "hello", actor: owner });
  expect(response.headers.get("content-type")).toBe("application/x-ndjson");
  expect(await lines(response)).toEqual([{ type: "text", text: "he" }, { type: "done", text: "codex:text:hello", model: "m" }]);
  const events: unknown[] = [];
  const result = await agents.run({ prompt: "hi", user: owner, provider: "claude", profile: "web", model: "x", schema: { type: "object" }, onEvent: event => events.push(event) });
  expect(result).toEqual({ text: "claude:web:hi", model: "x", value: { ok: true } });
  expect(events).toEqual([{ type: "text", text: "he" }]);
  expect(await agents.run({ prompt: "from a job", job: true })).toMatchObject({ text: "codex:text:from a job" });
  const status = await agents.status();
  expect(status.codex.account).toBe(owner.email);
  expect(status.antigravity.available).toBe(false);
  expect(await code(agents.run({ provider: "antigravity", prompt: "hi", user: owner }))).toBe("AGENT_PROFILE_UNSUPPORTED");
});

test("runs are refused without a token, for other people, and when malformed", async () => {
  expect((await post({ prompt: "x" }, {})).status).toBe(401);
  expect(await code(agents.run({ prompt: "x", user: null }))).toBe("AGENT_ACTOR_NOT_OWNER");
  expect((await post({ prompt: "x" })).status).toBe(400);
  expect((await post({ prompt: "x", actor: null })).status).toBe(400);
  expect(await code(agents.run({ prompt: "x", user: { email: "guest@example.test" } }))).toBe("AGENT_ACTOR_NOT_OWNER");
  expect(await code(agents.run({ prompt: "x", user: { email: "OWNER@example.test" } }))).toBe("ok");
  expect(await code(agents.run({ prompt: "", job: true }))).toBe("INVALID_AGENT_RUN");
  expect(await code(agents.run({ prompt: "x", job: true, provider: "gemini" as never }))).toBe("INVALID_AGENT_RUN");
});

test("failures, timeouts and cancellation reach the caller as errors, and every run is recorded", async () => {
  expect(await code(agents.run({ prompt: "boom", job: true }))).toBe("AGENT_RATE_LIMITED");
  expect(await code(agents.run({ prompt: "slow", job: true, timeoutMs: 1000 }))).toBe("AGENT_TIMEOUT");
  const stop = new AbortController();
  const cancelled = code(agents.run({ prompt: "slow cancel", job: true, signal: stop.signal }));
  await Bun.sleep(200);
  expect(active.now).toBe(1);
  expect((await agents.status()).codex.load.running).toBe(1);
  stop.abort();
  expect(await cancelled).toBe("AGENT_CANCELLED");
  for (let i = 0; i < 50 && active.now > 0; i++) await Bun.sleep(20);
  expect(active.now).toBe(0);
  expect((await agents.status()).codex.load.running).toBe(0);
  await Bun.sleep(100);
  const recent = (await runtime.execute("query", "recent", undefined, new Request(runtime.server.url), { user: owner })).value as { caller: string; outcome: string }[];
  const outcomes = recent.map(row => row.outcome);
  for (const outcome of ["ok", "AGENT_RATE_LIMITED", "AGENT_TIMEOUT", "AGENT_CANCELLED"]) expect(outcomes).toContain(outcome);
  expect(recent.every(row => row.caller === "typewriter")).toBe(true);
  expect(JSON.stringify(recent)).not.toContain("slow cancel");
});

test("no more runs than the cap happen at once", async () => {
  active.peak = 0;
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => agents.run({ prompt: `brief ${i}`, job: true })));
  expect(results).toHaveLength(6);
  expect(active.peak).toBe(2);
});

test("gate: long runs leave one slot free, the line is bounded, and waiting can be abandoned", async () => {
  const gate = new Gate(2, 1);
  const none = new AbortController().signal;
  const long = await gate.enter(true, none);
  let secondLong = false;
  const waiting = gate.enter(true, none).then(release => { secondLong = true; return release; });
  const short = await gate.enter(false, none);
  expect(secondLong).toBe(false);
  expect(await code(gate.enter(false, none))).toBe("AGENT_BUSY");
  short();
  await Bun.sleep(5);
  expect(secondLong).toBe(false);
  long();
  (await waiting)();
  expect(gate.load).toEqual({ running: 0, waiting: 0, cap: 2 });
  const hold = await gate.enter(false, none), hold2 = await gate.enter(false, none);
  const stop = new AbortController();
  const abandoned = code(gate.enter(false, stop.signal));
  stop.abort();
  expect(await abandoned).toBe("AGENT_CANCELLED");
  hold(); hold2();
  expect(gate.load.waiting).toBe(0);
});

test("the fake backend replaces the provider in a pebble's own tests", async () => {
  const undo = agents.use(async run => ({ text: run.prompt.toUpperCase(), model: null }));
  try { expect(await agents.run({ prompt: "abc", job: true })).toEqual({ text: "ABC", model: null }); } finally { undo(); }
  expect((await agents.run({ prompt: "abc", job: true })).text).toBe("codex:text:abc");
});

const direct = (runs: Runs, email: string, body: unknown) =>
  runs.handle(new Request("http://agents.test/v1/runs", { method: "POST", body: JSON.stringify(body) }), { user: { email }, token: { name: "t" }, write: async () => {} } as never);

test("a pinned owner refuses tokens and sessions of every other creator", async () => {
  const runs = new Runs({ codex: fake, claude: fake, antigravity: fake }, { codex: 2, claude: 2, antigravity: 2 }, "owner@example.test");
  expect(await code(runs.status({ user: { email: "other@example.test" } } as never))).toBe("AGENT_ACTOR_NOT_OWNER");
  expect((await direct(runs, "other@example.test", { prompt: "x", actor: "job" })).status).toBe(403);
  expect((await direct(runs, "other@example.test", { prompt: "x", actor: { email: "owner@example.test" } })).status).toBe(403);
  expect((await direct(runs, "Owner@example.test", { prompt: "x", actor: { email: "guest@example.test" } })).status).toBe(403);
  expect((await lines(await direct(runs, "Owner@example.test", { prompt: "x", actor: "job" }))).at(-1)).toMatchObject({ type: "done" });
});

test("a quiet run's stream sends blank lines so nothing on the way times it out", async () => {
  const runs = new Runs({ codex: fake, claude: fake, antigravity: fake }, { codex: 2, claude: 2, antigravity: 2 }, owner.email);
  runs.keepAliveMs = 30;
  const text = await (await direct(runs, "owner@example.test", { prompt: "brief pause", actor: owner })).text();
  expect(text.split("\n").filter(line => line === "").length).toBeGreaterThanOrEqual(3);
  expect(JSON.parse(text.trim().split("\n").at(-1)!)).toMatchObject({ type: "done" });
});

test("stopping ends runs in flight as interrupted and stops the adapters", async () => {
  let stopped = 0;
  const adapter = { ...fake, stop: async () => { stopped++; } };
  const runs = new Runs({ codex: adapter, claude: adapter, antigravity: adapter }, { codex: 2, claude: 2, antigravity: 2 }, owner.email);
  const response = await direct(runs, owner.email, { prompt: "slow", actor: owner });
  const events = lines(response);
  await Bun.sleep(50);
  await runs.stop();
  expect((await events).at(-1)).toMatchObject({ type: "error", error: { code: "AGENT_INTERRUPTED" } });
  expect(stopped).toBe(3);
  expect((await direct(runs, owner.email, { prompt: "late", actor: owner })).status).toBe(503);
});

test("no owner means no subscription access", async () => {
  const runs = new Runs({ codex: fake, claude: fake, antigravity: fake }, { codex: 1, claude: 1, antigravity: 1 });
  expect((await direct(runs, owner.email, { prompt: "x", actor: owner })).status).toBe(503);
  expect(await code(runs.status({ user: owner } as never))).toBe("AGENTS_NOT_CONFIGURED");
});

test("a connection failure is a BedrockError for runs and status", async () => {
  const original = process.env.AGENTS_URL!;
  const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  process.env.AGENTS_URL = String(closed.url);
  await closed.stop(true);
  try {
    await expect(agents.run({ prompt: "x", user: owner })).rejects.toMatchObject({ name: "BedrockError", code: "AGENT_UNAVAILABLE" });
    await expect(agents.status()).rejects.toMatchObject({ name: "BedrockError", code: "AGENT_UNAVAILABLE" });
  } finally { process.env.AGENTS_URL = original; }
});

test("images travel with a run and are checked first", async () => {
  const events: unknown[] = [];
  const png = { mime: "image/png" as const, data: "iVBORw0KGgo=" };
  expect(await agents.run({ prompt: "look", user: owner, images: [png], onEvent: event => events.push(event) })).toEqual({ text: "image/png:iVBORw0KGgo=", model: "m" });
  expect(events).toEqual([{ type: "reasoning", text: "hm" }]);
  expect((await agents.run({ prompt: "look", user: owner, images: [] })).text).toBe("none");
  expect(await code(agents.run({ prompt: "look", user: owner, images: [{ mime: "image/png", data: "data:image/png;base64,AAAA" }] }))).toBe("INVALID_AGENT_RUN");
  expect(await code(agents.run({ prompt: "look", user: owner, images: [{ mime: "image/svg+xml" as never, data: "AAAA" }] }))).toBe("INVALID_AGENT_RUN");
  expect(await code(agents.run({ prompt: "look", user: owner, images: Array.from({ length: 17 }, () => png) }))).toBe("INVALID_AGENT_RUN");
});

test("callers can list each provider's models", async () => {
  const models = await agents.models();
  expect(Object.keys(models).sort()).toEqual(["antigravity", "claude", "codex"]);
  expect(models.codex).toEqual([{ id: "m", name: "M", efforts: ["low"], images: true, default: true }]);
});

test("mcpServers are validated (loopback http or https only) and forwarded", async () => {
  expect((await agents.run({ prompt: "ok", user: owner, mcpServers: { einstein: { url: "http://127.0.0.1:9999/mcp", headers: { Authorization: "Bearer x" } } } })).text).toBe("codex:text:ok");
  expect((await agents.run({ prompt: "ok", user: owner, mcpServers: { remote: { url: "https://mcp.example.test/mcp" } } })).text).toBe("codex:text:ok");
  expect(await code(agents.run({ prompt: "ok", user: owner, mcpServers: { bad: { url: "http://example.com/mcp" } } }))).toBe("INVALID_AGENT_RUN");
  expect(await code(agents.run({ prompt: "ok", user: owner, mcpServers: { "bad name": { url: "http://127.0.0.1:9999/mcp" } } }))).toBe("INVALID_AGENT_RUN");
});

test("a caller is told when the model does not list the effort it asked for", async () => {
  expect((await agents.run({ prompt: "x", user: owner, effort: "low" })).text).toBe("codex:text:x");
  const refused = await agents.run({ prompt: "x", user: owner, effort: "high" }).then(() => null, error => error as { code: string; message: string });
  expect(refused?.code).toBe("AGENT_EFFORT_UNSUPPORTED");
  expect(refused?.message).toContain("It accepts: low.");
  expect((await post({ prompt: "x", effort: "high" })).status).toBe(400);
});

test("the agent profile: listed callers only, its fields only with it, sessions and questions", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "agents-ws-"));
  try {
    const events: unknown[] = [];
    const missing = await post({ actor: owner, prompt: "go", profile: "agent", workspace, session: "missing" });
    expect(missing.status).toBe(404);
    expect((await missing.json()).error.code).toBe("AGENT_SESSION_GONE");
    const first = await agents.run({ prompt: "go", user: owner, profile: "agent", workspace, web: true, onEvent: event => events.push(event) });
    expect(first).toEqual({ text: `${workspace}:true:`, model: "m", session: "s-new" });
    expect(events).toEqual([{ type: "session", id: "s-new" }]);
    expect((await agents.run({ prompt: "go", user: owner, profile: "agent", workspace, session: "s-new" })).session).toBe("s-s-new");
    expect(await code(agents.run({ prompt: "go", user: owner, profile: "text", workspace }))).toBe("INVALID_AGENT_RUN");
    expect(await code(agents.run({ prompt: "go", user: owner, profile: "agent", workspace: "relative/path" }))).toBe("INVALID_AGENT_RUN");
    expect(await code(agents.run({ prompt: "go", user: owner, profile: "agent", workspace, session: "../etc" }))).toBe("INVALID_AGENT_RUN");

    // A token the owner did not list may not have an unsandboxed agent.
    const other = ((await runtime.execute("mutation", "other", undefined, new Request(runtime.server.url), { user: owner })).value as { token: string }).token;
    const refused = await post({ prompt: "go", actor: owner, profile: "agent", workspace }, { authorization: `Bearer ${other}` });
    expect(refused.status).toBe(403);
    expect((await refused.json()).error.code).toBe("AGENT_PROFILE_FORBIDDEN");

    // A question reaches the caller and its answer reaches the agent; only that caller may answer.
    let asked = "";
    const pending = agents.run({ prompt: "ask", user: owner, profile: "agent", workspace, onEvent: event => { if (event.type === "question") asked = event.id; } });
    for (let i = 0; i < 100 && !asked; i++) await Bun.sleep(10);
    const answerAs = (bearer: string) => fetch(new URL("/v1/runs/answer", runtime.server.url), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify({ question: asked, answers: { q1: ["Metric"] } }) });
    expect((await answerAs(other)).status).toBe(404);
    expect(await agents.answer(asked, { q1: ["Metric"] })).toBe(true);
    expect((await pending).text).toBe(JSON.stringify({ q1: ["Metric"] }));
    expect(await agents.answer(asked, { q1: ["Again"] })).toBe(false);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test("idle sessions are deleted after their forks, and kept while the vendor refuses", async () => {
  const { Database } = await import("bun:sqlite");
  // drizzle comes with Bedrock, not with this package.
  const { drizzle } = await import(Bun.resolveSync("drizzle-orm/bun-sqlite", join(import.meta.dir, "../node_modules/bedrock/src"))) as { drizzle: (db: unknown) => any };
  const { readdirSync, readFileSync } = await import("node:fs");
  const { sessions } = await import("../src/schema");
  const sqlite = new Database(":memory:");
  for (const file of readdirSync(join(import.meta.dir, "../migrations")).filter(name => name.endsWith(".sql")).sort()) {
    for (const statement of readFileSync(join(import.meta.dir, "../migrations", file), "utf8").split("--> statement-breakpoint")) if (statement.trim()) sqlite.run(statement);
  }
  const db = drizzle(sqlite);
  const ctx = { read: async (fn: any) => fn({ db }), write: async (fn: any) => fn({ db }) } as any;
  const day = 26 * 60 * 60_000;
  const now = Date.now();
  db.insert(sessions).values([
    { id: "root", provider: "codex", caller: "c", workspace: "/w", parent: null, lastUsedAt: now - 2 * day },
    { id: "child", provider: "codex", caller: "c", workspace: "/w", parent: "root", lastUsedAt: now - 2 * day },
    { id: "fresh", provider: "codex", caller: "c", workspace: "/w", parent: null, lastUsedAt: now - 1000 },
    { id: "stuck", provider: "claude", caller: "c", workspace: "/w", parent: null, lastUsedAt: now - 2 * day },
  ]).run();
  const order: string[] = [];
  const forgetting = (refuse: boolean): Adapter => ({ ...fake, forget: async session => { if (refuse) throw new Error("not yet"); order.push(session); } });
  const runs = new Runs({ codex: forgetting(false), claude: forgetting(true), antigravity: fake }, { codex: 1, claude: 1, antigravity: 1 });
  expect(await runs.sweep(ctx, now)).toBe(2);
  expect(order).toEqual(["child", "root"]);
  expect(db.select({ id: sessions.id }).from(sessions).all().map((row: { id: string }) => row.id).sort()).toEqual(["fresh", "stuck"]);

  const { CodexRoutes } = await import("../src/codex");
  const { resume } = await import("../src/sessions");
  const record = { provider: "codex", caller: "c", workspace: "/w", lastUsedAt: now - 2 * day };
  db.insert(sessions).values([
    ...Array.from({ length: 100 }, (_, i) => ({ ...record, id: "absent-" + i, provider: "antigravity" })),
    { ...record, id: "legacy" }, { ...record, id: "main", codexModel: "" },
    { ...record, id: "web", codexModel: "chatgpt-web/sol" }, { ...record, id: "reuse", codexModel: "chatgpt-web/sol" },
  ]).run();
  const { resolve } = await import("node:path");
  expect(await resume(ctx, "reuse", "c", "codex", resolve("/w"))).toBe("chatgpt-web/sol");
  await expect(resume(ctx, "reuse", "c", "codex", resolve("/w"), "other")).rejects.toMatchObject({ code: "INVALID_AGENT_RUN" });
  await expect(resume(ctx, "reuse", "d", "codex", resolve("/w"))).rejects.toMatchObject({ code: "AGENT_SESSION_GONE" });
  const routed = (web?: Adapter) => new Runs({ codex: new CodexRoutes(forgetting(false), web), claude: fake, antigravity: fake }, { codex: 1, claude: 1, antigravity: 1 });
  expect(await routed().sweep(ctx, now)).toBe(1);
  expect(order.at(-1)).toBe("main");
  expect(await routed({ ...fake, forget: async id => { order.push("web:" + id); } }).sweep(ctx, now + 3_600_000)).toBe(1);
  expect(order.at(-1)).toBe("web:web");
  expect(sqlite.query("SELECT count(*) AS n FROM sessions WHERE id IN ('legacy','reuse','absent-0')").get()).toEqual({ n: 3 });
  db.insert(sessions).values({ ...record, id: "refused", codexModel: "chatgpt-web/sol" }).run();
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const pending = routed({ ...fake, forget: async () => { started.resolve(); await finish.promise; throw new Error("busy"); } }).sweep(ctx, now);
  await started.promise;
  await expect(resume(ctx, "refused", "c", "codex", resolve("/w"))).rejects.toMatchObject({ code: "AGENT_SESSION_GONE" });
  finish.resolve();
  expect(await pending).toBe(0);
  expect(await resume(ctx, "refused", "c", "codex", resolve("/w"))).toBe("chatgpt-web/sol");
  sqlite.close();
});

test("overflow ends with a readable error and the recorded cause even if the vendor resolves", async () => {
  const loud: Adapter = { ...fake, async run(_request, emit) {
    emit({ type: "text", text: "x".repeat(8 * 1024 * 1024) });
    return { text: "late", model: "m" };
  } };
  const runs = new Runs({ codex: loud, claude: fake, antigravity: fake }, { codex: 1, claude: 1, antigravity: 1 }, owner.email);
  let outcome = "";
  const ctx = { user: owner, write: async (fn: any) => fn({ db: {
    insert: () => ({ values: (row: any) => ({ run: () => { outcome = row.outcome; } }) }),
    delete: () => ({ where: () => ({ run: () => {} }) }),
  } }) } as any;
  const response = await runs.handle(new Request("http://localhost/", { method: "POST", body: JSON.stringify({ actor: owner, prompt: "go" }) }), ctx);
  expect(await lines(response)).toMatchObject([{ type: "error", error: { code: "AGENT_OUTPUT_LIMIT" } }]);
  expect(outcome).toBe("AGENT_OUTPUT_LIMIT");
});
