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
  async run(request, emit, signal) {
    active.peak = Math.max(active.peak, ++active.now);
    try {
      if (request.prompt === "boom") throw fail("AGENT_RATE_LIMITED", "Limit reached.", "Wait.");
      if (request.prompt.startsWith("slow")) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(fail("AGENT_CANCELLED", "Cancelled.", "Retry."))));
      if (request.prompt.startsWith("brief")) await Bun.sleep(150);
      emit({ type: "text", text: "he" });
      return { text: `${request.provider}:${request.profile}:${request.prompt}`, model: request.model ?? "m", ...(request.schema ? { value: { ok: true } } : {}) };
    } finally { active.now--; }
  },
};

const keys = ["BEDROCK_HOME", "BEDROCK_IDENTITY_SECRET", "BEDROCK_CREATORS", "BEDROCK_API_URL", "AGENTS_OWNER", "AGENTS_TOKEN", "AGENTS_URL"];
const saved = new Map(keys.map(key => [key, process.env[key]]));

beforeAll(async () => {
  delete process.env.BEDROCK_API_URL;
  home = await mkdtemp(join(tmpdir(), "agents-test-"));
  process.env.BEDROCK_HOME = home;
  process.env.BEDROCK_IDENTITY_SECRET = "test-secret";
  process.env.BEDROCK_CREATORS = JSON.stringify([owner.email]);
  process.env.AGENTS_OWNER = owner.email;
  const pebble = createPebble({ codex: fake, claude: fake }, { codex: 2 });
  runtime = await startPebble({ dir: join(import.meta.dir, ".."), dataDir: join(home, "data"), port: 0,
    pebble: { ...pebble, mutations: { key: mutation(ctx => ctx.tokens.create({ name: "typewriter", permissions: ["profile:caller"] })) } } });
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
const lines = async (response: Response) => (await response.text()).trim().split("\n").map(line => JSON.parse(line) as RunEvent);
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
