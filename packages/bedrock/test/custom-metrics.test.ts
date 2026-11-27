import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { startDaemon } from "../src/daemon";
import { setup } from "../src/daemon/config";
import { createArchive } from "../src/daemon/archive";
import { tempDirectory } from "./helpers";

test("real daemon custom metrics cross IPC, enforce scopes, clamp browsers and accept idle reports without wake", async () => {
  const temp = tempDirectory(), home = join(temp.dir, "home"), source = join(temp.dir, "source");
  await setup(home, "example.test", "creator@example.test", 0);
  const daemon = await startDaemon({ home, idleTimeoutForTests: 2500 });
  const token = (await Bun.file(join(home, "admin-token")).text()).trim();
  const api = (path: string, init: RequestInit = {}, bearer = token) => fetch(new URL(path, daemon.server.url), { ...init, headers: { host: "bedrock.example.test", authorization: `Bearer ${bearer}` } });
  const request = (path: string, init: RequestInit = {}) => fetch(new URL(path, daemon.server.url), { ...init, headers: { host: "sample.example.test", ...init.headers } });
  const post = (samples: unknown[], origin = "https://sample.example.test") => request("/_bedrock/metrics", { method: "POST", headers: { origin, "content-type": "text/plain", authorization: "Bearer discarded", cookie: "unrelated=discarded" }, body: JSON.stringify({ v: 1, samples }) });
  await Bun.write(join(source, "pebble.ts"), `import {definePebble,query,metric} from 'bedrock';
export default definePebble({name:'sample',access:'public',metrics:{exports:metric.counter(),queue:metric.gauge({source:'client'}),first_open:metric.timing({source:'client',labels:{page:['home','editor']}}),clicks:metric.counter({source:'client'})},queries:{report:query(ctx=>{ctx.metrics.exports.add(3);return 'ok'})}});`);
  const archive = join(temp.dir, "upload.tar.gz"); await createArchive(source, archive);
  try {
    const deployed = await (await api("/api/deploy?name=sample", { method: "POST", body: Bun.file(archive) })).json();
    expect(deployed.ok).toBe(true);
    expect((await request("/_bedrock/q/report", { method: "POST", headers: { origin: "https://sample.example.test" }, body: "null" })).status).toBe(200);
    await Bun.sleep(1100);
    const mint = async (pebbles: string[], actions: string[]) => (await (await api("/api/tokens", { method: "POST", body: JSON.stringify({ scope: { pebbles, actions } }) })).json()).value.token;
    for (const action of ["status", "monitor"]) {
      const bearer = await mint(["sam*"], [action]);
      expect((await api("/api/pebbles/sample/custom-metrics", {}, bearer)).status).toBe(200);
    }
    expect((await api("/api/pebbles/sample/custom-metrics", {}, await mint(["sample"], ["logs"]))).status).toBe(403);
    expect((await api("/api/pebbles/sample/custom-metrics", {}, await mint(["other"], ["status"]))).status).toBe(403);
    const record = async () => (await (await api("/api/pebbles")).json()).value[0];
    for (let i = 0; i < 120 && (await record()).status !== "idle"; i++) await Bun.sleep(50);
    expect((await record()).status).toBe("idle");
    expect((await request("/_bedrock/metrics", { headers: { "sec-fetch-site": "same-origin" } })).status).toBe(403);
    expect((await post([{ m: "first_open", op: "record", v: 1, l: { page: "home" } }], "https://evil.test")).status).toBe(403);
    expect((await request("/_bedrock/metrics", { method: "POST", headers: { origin: "https://sample.example.test", "content-type": "text/plain" }, body: "x".repeat(16385) })).status).toBe(413);
    expect((await request("/_bedrock/metrics", { method: "POST", headers: { origin: "https://sample.example.test", "content-type": "text/plain" }, body: '{"v":1,"samples":{}}' })).status).toBe(400);
    const result = await (await post([{ m: "first_open", op: "record", v: 900000, l: { page: "home" } }, { m: "queue", op: "set", v: -1e15 }, { m: "clicks", op: "add", v: 0 }, { m: "exports", op: "add", v: 1 }, { m: "first_open", op: "record", v: 1, l: { page: "personal-data" } }, { m: "queue", op: "record", v: 1 }, { m: "unknown", op: "add", v: 1 }])).json();
    expect(result.value.accepted).toBe(3);
    const response = await (await api("/api/pebbles/sample/custom-metrics?since=1h")).json();
    expect(response.value.rows.find((r: any) => r.metric === "exports").value.sum).toBe(3);
    expect(response.value.rows.find((r: any) => r.metric === "first_open")).toMatchObject({ value: { count: 1, sum_s: 600, max_s: 600 }, p95: { lower: 10, upper: null, unit: "s", count: 1 } });
    expect(response.value.rows.find((r: any) => r.metric === "queue").value.last).toBe(-1e12);
    expect(response.value.rows.find((r: any) => r.metric === "clicks").value.sum).toBe(1);
    expect(response.value.drops.custom_invalid).toBe(4);
    expect(response.value.definitions).toHaveLength(4);
    await Bun.write(join(temp.dir, "sample-response.json"), JSON.stringify(response, null, 2));
    // Keep one actual response for the implementation report outside the checkout.
    await Bun.write("/dev/shm/bedrock-custom-metrics-response.json", JSON.stringify(response, null, 2));
    const status = (await (await api("/api/status")).json()).value;
    expect(status.pebbles[0].custom_metrics.count).toBe(4);
    const cli = Bun.spawn([process.execPath, resolve(import.meta.dir, "../src/cli/index.ts"), "metrics", "sample", "--custom", "first_open", "--json"], { env: { ...process.env, BEDROCK_HOME: home, BEDROCK_URL: undefined, BEDROCK_TOKEN: undefined }, stdout: "pipe", stderr: "pipe" });
    const cliResult = JSON.parse(await new Response(cli.stdout).text()); expect(await cli.exited).toBe(0);
    expect(cliResult.value.rows).toHaveLength(1); expect(cliResult.value.definitions).toHaveLength(1);
    let limited: Response | undefined;
    for (let i = 0; i < 25; i++) { const r = await post(Array.from({ length: 50 }, () => ({ m: "clicks", op: "add", v: 1000 }))); if (r.status === 429) { limited = r; break; } }
    expect(limited?.status).toBe(429); expect(Number(limited?.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await record()).status).toBe("idle"); expect((await record()).pid).toBeNull();
    // Retained policy still gates admission after the child is asleep.
    await Bun.write(join(deployed.value.release, ".bedrock-idle.json"), JSON.stringify({ safe: true, access: "creators", metrics: {} }));
    expect((await post([{ m: "clicks", op: "add", v: 1 }])).status).toBe(401);
    expect((await api("/api/pebbles/sample?confirm=true", { method: "DELETE" })).status).toBe(200);
    await Bun.sleep(100);
    expect((await daemon.telemetry.query({ kind: "custom", pebble: "sample", from: 0, to: Date.now(), step: 60, limit: 1000 })).rows).toEqual([]);
  } finally { await daemon.stop(); temp.cleanup(); }
}, 20000);

test("bedrock dev custom metrics use live declarations without a retained release", async () => {
  const temp = tempDirectory(), home = join(temp.dir, "home"), source = join(temp.dir, "source");
  await setup(home, "localhost", undefined, 0);
  await Bun.write(join(source, "pebble.ts"), `import {definePebble,metric} from ${JSON.stringify(resolve(import.meta.dir, "../src/index.ts"))}; export default definePebble({name:'sample',metrics:{first_open:metric.timing({source:'client'})}});`);
  const daemon = await startDaemon({ home, domain: "localhost", dev: true, devPebble: { name: "sample", dir: source } });
  try {
    const token = (await Bun.file(join(home, "admin-token")).text()).trim();
    const r = await fetch(new URL("/_bedrock/metrics", daemon.server.url), { method: "POST", headers: { host: `sample.localhost:${daemon.server.port}`, origin: `http://sample.localhost:${daemon.server.port}`, "content-type": "text/plain" }, body: JSON.stringify({ v: 1, samples: [{ m: "first_open", op: "record", v: 10 }] }) });
    expect(r.status).toBe(202);
    const response = await fetch(new URL("/api/pebbles/sample/custom-metrics", daemon.server.url), { headers: { host: "bedrock.localhost", authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200); expect((await response.json()).value.rows[0].value.sum_s).toBe(.01);
  } finally { await daemon.stop(); temp.cleanup(); }
}, 10000);

test("all server contexts share the nonblocking custom metrics handle", async () => {
  const temp = tempDirectory(), home = join(temp.dir, "home"), source = join(temp.dir, "source");
  await setup(home, "example.test", undefined, 0);
  await Bun.write(join(source, "pebble.ts"), `import {definePebble,metric,query,mutation,job,service,socket,detached} from 'bedrock';
export default definePebble({name:'sample',metrics:{calls:metric.counter()},
queries:{q:query(ctx=>{ctx.metrics.calls.add();return 1})},mutations:{m:mutation(ctx=>{ctx.metrics.calls.add();return 1})},
services:{s:service({start(ctx){ctx.metrics.calls.add();return 1}})},
jobs:{j:job('0 0 1 1 *',ctx=>ctx.metrics.calls.add())},
sockets:{'/socket':socket({message(){},open(ws,ctx){ctx.metrics.calls.add();ws.close()}})},
routes:{'GET /route':(_r,_s,ctx)=>{ctx.metrics.calls.add();return new Response('ok')},'GET /detached':detached((_r,_s,ctx)=>{ctx.metrics.calls.add();return new Response('ok')})}});`);
  const daemon = await startDaemon({ home });
  const token = (await Bun.file(join(home, "admin-token")).text()).trim();
  const api = (path: string, init: RequestInit = {}) => fetch(new URL(path, daemon.server.url), { ...init, headers: { host: "bedrock.example.test", authorization: `Bearer ${token}` } });
  try {
    const archive = join(temp.dir, "upload.tar.gz"); await createArchive(source, archive);
    expect((await api("/api/deploy?name=sample", { method: "POST", body: Bun.file(archive) })).status).toBe(200);
    for (const path of ["/_bedrock/q/q", "/_bedrock/m/m", "/route", "/detached"]) expect((await fetch(new URL(path, daemon.server.url), { method: path.startsWith("/_bedrock") ? "POST" : "GET", headers: { host: "sample.example.test", origin: "https://sample.example.test" }, ...(path.startsWith("/_bedrock") ? { body: "null" } : {}) })).status).toBe(200);
    expect((await api("/api/jobs/sample?job=j", { method: "POST" })).status).toBe(200);
    const { HeaderWebSocket } = await import("./helpers");
    const ws = new HeaderWebSocket(new URL(`ws://127.0.0.1:${daemon.server.port}/socket`), { headers: { host: "sample.example.test", origin: "https://sample.example.test" } });
    await new Promise<void>((resolve, reject) => { ws.onclose = () => resolve(); ws.onerror = reject; });
    await Bun.sleep(1100);
    const result = await (await api("/api/pebbles/sample/custom-metrics?step=1d&since=1d")).json();
    expect(result.value.rows[0].value).toEqual({ count: 7, sum: 7 });
  } finally { await daemon.stop(); temp.cleanup(); }
}, 15000);
