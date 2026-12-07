import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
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
  async run(request, emit, signal) {
    active.peak = Math.max(active.peak, ++active.now);
    try {
      if (request.prompt === "boom") throw fail("AGENT_RATE_LIMITED", "Limit reached.", "Wait.");
      if (request.prompt.startsWith("slow")) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(fail("AGENT_CANCELLED", "Cancelled.", "Retry."))));
      if (request.prompt.startsWith("brief")) await Bun.sleep(150);
      if (request.prompt === "look") { emit({ type: "reasoning", text: "hm" }); return { text: (request.images ?? []).map(image => `${image.mime}:${image.data}`).join("|") || "none", model: "m" }; }
      emit({ type: "text", text: "he" });
      return { text: `${request.provider}:${request.profile}:${request.prompt}`, model: request.model ?? "m", ...(request.schema ? { value: { ok: true } } : {}) };
    } finally { active.now--; }
  },
};

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "agents-test-"));
  process.env.BEDROCK_HOME = home;
  process.env.BEDROCK_IDENTITY_SECRET = "test-secret";
  process.env.BEDROCK_CREATORS = JSON.stringify([owner.email]);
  const pebble = createPebble({ codex: fake, claude: fake, antigravity: fake }, { codex: 2 });
  runtime = await startPebble({ dir: join(import.meta.dir, ".."), dataDir: join(home, "data"), port: 0,
    pebble: { ...pebble, mutations: { key: mutation(ctx => ctx.tokens.create({ name: "typewriter", permissions: ["profile:caller"] })) } } });
  token = ((await runtime.execute("mutation", "key", undefined, new Request(runtime.server.url), { user: owner })).value as { token: string }).token;
  process.env.AGENTS_URL = String(runtime.server.url);
  process.env.AGENTS_TOKEN = token;
});
afterAll(async () => { await runtime.stop(); await rm(home, { recursive: true, force: true }); });

const post = (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${token}` }) =>
  fetch(new URL("/v1/runs", runtime.server.url), { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const lines = async (response: Response) => (await response.text()).trim().split("\n").map(line => JSON.parse(line) as RunEvent);
const code = (promise: Promise<unknown>) => promise.then(() => "ok", error => (error as { code: string }).code);

test("a caller's run streams events and ends with one result", async () => {
  const response = await post({ prompt: "hello" });
  expect(response.headers.get("content-type")).toBe("application/x-ndjson");
  expect(await lines(response)).toEqual([{ type: "text", text: "he" }, { type: "done", text: "codex:text:hello", model: "m" }]);
  const events: unknown[] = [];
  const result = await agents.run({ prompt: "hi", user: owner, provider: "claude", profile: "web", model: "x", schema: { type: "object" }, onEvent: event => events.push(event) });
  expect(result).toEqual({ text: "claude:web:hi", model: "x", value: { ok: true } });
  expect(events).toEqual([{ type: "text", text: "he" }]);
  expect(await agents.run({ prompt: "from a job", user: null })).toMatchObject({ text: "codex:text:from a job" });
  expect((await agents.status()).antigravity).toMatchObject({ available: true, load: { cap: 2 } });
});

test("runs are refused without a token, for other people, and when malformed", async () => {
  expect((await post({ prompt: "x" }, {})).status).toBe(401);
  expect(await code(agents.run({ prompt: "x", user: { email: "guest@example.test" } }))).toBe("AGENT_ACTOR_NOT_OWNER");
  expect(await code(agents.run({ prompt: "x", user: { email: "OWNER@example.test" } }))).toBe("ok");
  expect(await code(agents.run({ prompt: "", user: null }))).toBe("INVALID_AGENT_RUN");
  expect(await code(agents.run({ prompt: "x", user: null, provider: "gemini" as never }))).toBe("INVALID_AGENT_RUN");
});

test("failures, timeouts and cancellation reach the caller as errors, and every run is recorded", async () => {
  expect(await code(agents.run({ prompt: "boom", user: null }))).toBe("AGENT_RATE_LIMITED");
  expect(await code(agents.run({ prompt: "slow", user: null, timeoutMs: 1000 }))).toBe("AGENT_TIMEOUT");
  const stop = new AbortController();
  const cancelled = code(agents.run({ prompt: "slow cancel", user: null, signal: stop.signal }));
  await Bun.sleep(200);
  expect(active.now).toBe(1);
  stop.abort();
  await cancelled;
  for (let i = 0; i < 50 && active.now > 0; i++) await Bun.sleep(20);
  expect(active.now).toBe(0);
  await Bun.sleep(100);
  const recent = (await runtime.execute("query", "recent", undefined, new Request(runtime.server.url), { user: owner })).value as { caller: string; outcome: string }[];
  const outcomes = recent.map(row => row.outcome);
  for (const outcome of ["ok", "AGENT_RATE_LIMITED", "AGENT_TIMEOUT", "AGENT_CANCELLED"]) expect(outcomes).toContain(outcome);
  expect(recent.every(row => row.caller === "typewriter")).toBe(true);
  expect(JSON.stringify(recent)).not.toContain("slow cancel");
});

test("no more runs than the cap happen at once", async () => {
  active.peak = 0;
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => agents.run({ prompt: `brief ${i}`, user: null })));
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
  try { expect(await agents.run({ prompt: "abc", user: null })).toEqual({ text: "ABC", model: null }); } finally { undo(); }
  expect((await agents.run({ prompt: "abc", user: null })).text).toBe("codex:text:abc");
});

const direct = (runs: Runs, email: string, body: unknown) =>
  runs.handle(new Request("http://agents.test/v1/runs", { method: "POST", body: JSON.stringify(body) }), { user: { email }, token: { name: "t" }, write: async () => {} } as never);

test("a pinned owner refuses tokens and sessions of every other creator", async () => {
  const runs = new Runs({ codex: fake, claude: fake, antigravity: fake }, { codex: 2, claude: 2, antigravity: 2 }, "owner@example.test");
  expect((await direct(runs, "other@example.test", { prompt: "x" })).status).toBe(403);
  expect((await direct(runs, "other@example.test", { prompt: "x", actor: { email: "owner@example.test" } })).status).toBe(403);
  expect((await direct(runs, "Owner@example.test", { prompt: "x", actor: { email: "guest@example.test" } })).status).toBe(403);
  expect((await lines(await direct(runs, "Owner@example.test", { prompt: "x" }))).at(-1)).toMatchObject({ type: "done" });
});

test("stopping ends runs in flight as interrupted and stops the adapters", async () => {
  let stopped = 0;
  const adapter = { ...fake, stop: async () => { stopped++; } };
  const runs = new Runs({ codex: adapter, claude: adapter, antigravity: adapter }, { codex: 2, claude: 2, antigravity: 2 });
  const response = await direct(runs, owner.email, { prompt: "slow" });
  const events = lines(response);
  await Bun.sleep(50);
  await runs.stop();
  expect((await events).at(-1)).toMatchObject({ type: "error", error: { code: "AGENT_INTERRUPTED" } });
  expect(stopped).toBe(3);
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
