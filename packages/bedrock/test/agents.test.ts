import { expect, test } from "bun:test";
import { join } from "node:path";
import { tempDirectory } from "./helpers";
import { setup } from "../src/daemon/config";
import { openDaemonDatabase } from "../src/daemon/db";
import { createSessions } from "../src/auth/sessions";
import { startDaemon } from "../src/daemon";
import { createArchive } from "../src/daemon/archive";

const email = "owner@example.test";

// A provider that speaks the agents wire format, so this test covers bedrock/agents and the path between two
// pebbles (token, loopback Host routing, streaming, cancellation) without starting an agent CLI.
const provider = `import { definePebble, detached, publicRoute } from "bedrock";
const seen = { cancelled: 0, callers: [] as string[] };
export default definePebble({ name: "agents", access: "creators", tokens: { profiles: { caller: ["route:POST /v1/runs", "route:GET /v1/status"] } }, routes: {
  "GET /seen": publicRoute(() => Response.json(seen)),
  "GET /v1/status": detached(async () => Response.json({ ok: true, value: { codex: { available: true } } })),
  "POST /v1/runs": detached(async (request, _server, ctx) => {
    const body = await request.json();
    seen.callers.push(ctx.token?.name ?? "none");
    if (body.actor !== "job" && body.actor?.email !== ctx.user?.email) return Response.json({ ok: false, error: { code: "AGENT_ACTOR_NOT_OWNER", message: "Owner only.", hint: "Sign in as the owner." } }, { status: 403 });
    const line = (value: unknown) => new TextEncoder().encode(JSON.stringify(value) + "\\n");
    return new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(line({ type: "text", text: "he" }));
        if (body.prompt === "hello") {
          controller.enqueue(line({ type: "tool", name: "webSearch", id: "w1" }));
          controller.enqueue(line({ type: "tool_done", id: "w1", ok: true, durationMs: 5, input: { kind: "search", query: "q" }, sources: [{ title: "T", url: "https://example.org/" }] }));
        }
        if (body.prompt === "slow") { request.signal.addEventListener("abort", () => { seen.cancelled++; }); return; }
        controller.enqueue(line({ type: "done", text: "answer:" + body.prompt, model: "m" }));
        controller.close();
      },
      cancel() { seen.cancelled++; },
    }), { headers: { "content-type": "application/x-ndjson" } });
  }),
} });`;

const caller = `import { definePebble, detached, publicRoute, job } from "bedrock";
import { agents } from "bedrock/agents";
let fromJob = "";
export default definePebble({ name: "writer", access: "public", routes: {
  "POST /ask": publicRoute(detached(async request => {
    const { prompt, email } = await request.json();
    const events: unknown[] = [];
    try { return Response.json({ result: await agents.run({ prompt, user: email ? { email } : null, signal: request.signal, onEvent: event => events.push(event) }), events }); }
    catch (error) { return Response.json({ code: (error as { code?: string }).code, hint: (error as { hint?: string }).hint }, { status: 502 }); }
  })),
  "GET /status": publicRoute(detached(async () => Response.json(await agents.status()))),
  "GET /job": publicRoute(() => Response.json({ fromJob })),
}, jobs: { nightly: job("0 3 * * *", async () => { fromJob = (await agents.run({ prompt: "job", job: true })).text; }, { transaction: false }) } });`;

test("a pebble runs an agent through the provider pebble: token, loopback, stream, cancel, job", async () => {
  const temp = tempDirectory();
  const home = join(temp.dir, "home");
  await setup(home, "example.test", email, 0);
  const db = await openDaemonDatabase(home);
  createSessions(db.db).user(email, "Owner");
  const daemon = await startDaemon({ home });
  try {
    const admin = (await Bun.file(join(home, "admin-token")).text()).trim();
    const api = (path: string, init: RequestInit = {}) => fetch(new URL(path, daemon.server.url), { ...init, headers: { host: "bedrock.example.test", authorization: `Bearer ${admin}`, "content-type": "application/json", ...init.headers } });
    for (const [name, source] of [["agents", provider], ["writer", caller]] as const) {
      const dir = join(temp.dir, name);
      await Bun.write(join(dir, "pebble.ts"), source);
      const archive = join(temp.dir, `${name}.tar.gz`);
      await createArchive(dir, archive);
      expect((await api(`/api/deploy?name=${name}`, { method: "POST", body: Bun.file(archive) })).status).toBe(200);
    }
    const writer = (path: string, init: RequestInit = {}) => fetch(new URL(path, daemon.server.url), { ...init, headers: { host: "writer.example.test", "content-type": "application/json", ...init.headers } });
    const ask = (body: unknown, init: RequestInit = {}) => writer("/ask", { method: "POST", body: JSON.stringify(body), ...init });

    const unconfigured = await (await ask({ prompt: "x", email })).json();
    expect(unconfigured.code).toBe("AGENTS_NOT_CONFIGURED");
    expect(unconfigured.hint).toContain("bedrock connect <this pebble> agents");

    const minted = await (await api(`/api/pebbles/agents/service-tokens?as=${email}`, { method: "POST", body: JSON.stringify({ name: "writer", permissions: ["profile:caller"] }) })).json();
    expect(minted.value.token).toStartWith("brk_");
    expect((await api("/api/pebbles/writer/secrets", { method: "PUT", body: JSON.stringify({ set: { AGENTS_URL: "https://agents.example.test", AGENTS_TOKEN: minted.value.token }, restart: true }) })).status).toBe(200);

    expect((await (await ask({ prompt: "anonymous" })).json()).code).toBe("AGENT_ACTOR_NOT_OWNER");
    expect(await (await ask({ prompt: "hello", email })).json()).toEqual({ result: { text: "answer:hello", model: "m" }, events: [
      { type: "text", text: "he" },
      { type: "tool", name: "webSearch", id: "w1" },
      { type: "tool_done", id: "w1", ok: true, durationMs: 5, input: { kind: "search", query: "q" }, sources: [{ title: "T", url: "https://example.org/" }] },
    ] });
    expect((await (await ask({ prompt: "hello", email: "guest@example.test" })).json()).code).toBe("AGENT_ACTOR_NOT_OWNER");
    expect(await (await writer("/status")).json()).toEqual({ codex: { available: true } });

    const run = await api("/api/jobs/writer?job=nightly", { method: "POST" });
    expect(run.status).toBe(200);
    expect(await (await writer("/job")).json()).toEqual({ fromJob: "answer:job" });

    const stop = new AbortController();
    const slow = ask({ prompt: "slow", email }, { signal: stop.signal }).catch(() => null);
    await Bun.sleep(500);
    stop.abort();
    await slow;
    const agentsPage = () => fetch(new URL("/seen", daemon.server.url), { headers: { host: "agents.example.test" } }).then(response => response.json());
    let seen = await agentsPage();
    for (let i = 0; i < 40 && seen.cancelled === 0; i++) { await Bun.sleep(50); seen = await agentsPage(); }
    expect(seen.cancelled).toBeGreaterThan(0);
    expect(new Set(seen.callers)).toEqual(new Set(["writer"]));
  } finally { await daemon.stop(); db.close(); temp.cleanup(); }
}, 60_000);
