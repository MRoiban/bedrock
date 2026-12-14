import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdir, rm } from "node:fs/promises";
import { tempDirectory } from "../../../test/helpers";
import { Telemetry } from "./index";
import { PebbleLogs } from "../logs";
import { sampleResources } from "./resources";
import type { Query } from "./model";
const query = (kind: Query["kind"]): Query => ({ kind, pebble: "test", from: 0, to: Date.now() + 1000, step: 60, limit: 1000 });
async function settle(store: Telemetry) { store.flush(); await Bun.sleep(150); }

test("telemetry Worker keeps exact RED, separates abort/4xx/body failures, caps and scrubs logs", async () => {
  const temp = tempDirectory(); const store = new Telemetry(temp.dir, () => []);
  const logs = new PebbleLogs(temp.dir, "test", undefined, undefined, undefined, undefined, undefined, undefined, { store, name: "test" });
  try {
    logs.protect(["very-private-secret"]);
    for (let i = 0; i < 100; i++) { const request = store.begin("test", "GET", "/private/123?secret=yes", "ordinary"); request.headers(i < 10 ? 500 : i < 20 ? 404 : 200); request.finish(i >= 20 && i < 25 ? "failure" : i >= 25 && i < 30 ? "abort" : undefined); request.finish(); }
    const stream = store.begin("test", "GET", "/stream", "ordinary"); stream.headers(200, true); stream.finish();
    const ws = store.begin("test", "GET", "/ws", "websocket"); ws.headers(101); expect(store.now("test").websocket).toMatchObject({ open_sockets: 1 }); ws.finish();
    // The limiter counts per calendar second; start early in one so all 61 writes share a window.
    while (Date.now() % 1000 > 300) await Bun.sleep(5);
    logs.write(new TextEncoder().encode("very-private-secret " + "x".repeat(17000) + "\n"), "stderr", "run");
    for (let i = 0; i < 60; i++) logs.write(new TextEncoder().encode(`line ${i}\n`));
    await settle(store);
    const metrics = await store.query(query("metrics"));
    expect(metrics.rows.find((row: any) => row.traffic === "ordinary")).toMatchObject({ starts: 100, completions: 100, failures: 15, client_aborts: 5, client_errors: 10, inflight: 0 });
    expect(metrics.rows.find((row: any) => row.traffic === "stream")).toMatchObject({ starts: 1, completions: 1 });
    const page = await store.query(query("logs"));
    expect(page.rows).toHaveLength(50); expect(JSON.stringify(page.rows)).not.toContain("very-private-secret");
    expect(page.rows.at(-1).stream).toBe("stderr"); expect(Buffer.byteLength(page.rows.at(-1).text)).toBeLessThanOrEqual(16384);
    expect(store.drops("test")).toMatchObject({ log_rate: 11, log_truncated: 1 });
    expect(await Bun.file(join(temp.dir, "pebbles/test/logs/pebble.log")).exists()).toBe(false);
    expect(await (await logs.response(false, new AbortController().signal)).text()).toContain("[REDACTED]");
    expect(JSON.stringify((await store.query(query("events"))).rows)).not.toContain("secret=yes");
  } finally { logs.close(); await store.close(); temp.cleanup(); }
});

test("telemetry Worker storage denial drops without throwing on ingestion", async () => {
  const temp = tempDirectory(); await mkdir(join(temp.dir, "observability.sqlite"));
  const store = new Telemetry(temp.dir, () => []);
  try {
    store.lifecycle("test", "spawn"); await settle(store);
    expect(store.drops("test").storage).toBe(1);
    await rm(join(temp.dir, "observability.sqlite"), { recursive: true });
    const req = store.begin("test", "GET", "/", "ordinary"); req.headers(200); req.finish();
    await settle(store);
    expect(store.drops("test").storage).toBeGreaterThan(1);
  } finally { await store.close(); temp.cleanup(); }
});

test("resource sampling omits idle/unreadable cgroups and keeps live deltas without wakes", async () => {
  const temp = tempDirectory();
  try {
    let now = 1700000000000;
    const groups = [{ pebble: "idle", paths: [] }, { pebble: "gone", paths: [join(temp.dir, "gone")] }];
    for (let day = 0; day < 8; day++) {
      now += 86400000;
      expect(await sampleResources(groups, () => now)).toEqual([]);
    }
    await Bun.write(join(temp.dir, "memory.current"), "123"); await Bun.write(join(temp.dir, "memory.swap.current"), "456");
    await Bun.write(join(temp.dir, "cpu.stat"), "usage_usec 100\n"); await Bun.write(join(temp.dir, "memory.events"), "oom_kill 1\n");
    await sampleResources([{ pebble: "test", paths: [temp.dir] }], () => now);
    now += 15000;
    await Bun.write(join(temp.dir, "cpu.stat"), "usage_usec 600\n"); await Bun.write(join(temp.dir, "memory.events"), "oom_kill 2\n");
    expect((await sampleResources([{ pebble: "test", paths: [temp.dir] }], () => now))[0]).toMatchObject({ value: { resident: 123, swap: 456, cpu_us: 500, oom_kills: 1, interval_ms: 15000, source: "cgroup" } });
  } finally { temp.cleanup(); }
});

test("storage retry deadline does not slide under continuing ingestion", async () => {
  const temp = tempDirectory(); await mkdir(join(temp.dir, "observability.sqlite"));
  const store = new Telemetry(temp.dir, () => []);
  try {
    await store.faultForTests(null, 150);
    store.lifecycle("test", "spawn"); await settle(store);
    await rm(join(temp.dir, "observability.sqlite"), { recursive: true });
    // Continue querying/ingesting rather than resetting the retry clock on repair.
    for (let i = 0; i < 8; i++) {
      store.lifecycle("test", "ready"); store.flush();
      await store.query(query("lifecycle")).catch(() => null);
      await Bun.sleep(30);
    }
    expect((await store.query(query("lifecycle"))).rows.length).toBeGreaterThan(0);
    expect(store.drops("test").storage).toBeGreaterThan(0);
  } finally { await store.close(); temp.cleanup(); }
});

test("log byte cap preserves UTF-8 and empty lines", async () => {
  const temp = tempDirectory(), store = new Telemetry(temp.dir, () => []);
  const logs = new PebbleLogs(temp.dir, "test", undefined, undefined, undefined, undefined, undefined, undefined, { store, name: "test" });
  try {
    logs.write(new TextEncoder().encode("a" + "😀".repeat(5000) + "\n\n"));
    const page = await store.query(query("logs"));
    expect(page.rows).toHaveLength(2);
    expect(page.rows[0].text).toBe("");
    expect(Buffer.byteLength(page.rows[1].text)).toBeLessThanOrEqual(16384);
    expect(page.rows[1].text).not.toContain("�");
  } finally { logs.close(); await store.close(); temp.cleanup(); }
});

test("pipe logs redact before live delivery and storage across arbitrary UTF-8 chunks", async () => {
  const temp = tempDirectory(), store = new Telemetry(temp.dir, () => []);
  const logs = new PebbleLogs(temp.dir, "test", undefined, undefined, undefined, undefined, undefined, undefined, { store, name: "test" });
  const stop = new AbortController();
  try {
    logs.protect(["secret-é"]);
    logs.protect(["secret-é-long", "trailing-secret\n"]);
    const live = (await logs.response(true, stop.signal)).body!.getReader();
    const text = "😀 secret-é-long\ntrailing-secret\n\n" + "x".repeat(70000) + "\nlast secret-é";
    const bytes = new TextEncoder().encode(text);
    await logs.pump(new ReadableStream({ start(controller) {
      for (let i = 0; i < bytes.length;) {
        const end = i + (i < 38 ? 1 : 4093);
        controller.enqueue(bytes.subarray(i, end)); i = end;
      }
      controller.close();
    } }), "stderr", "run");
    const page = await store.query(query("logs"));
    expect(page.rows.map((row: { text: string }) => row.text)).toEqual([
      "last [REDACTED]", "x".repeat(16384), "", "[REDACTED]", "😀 [REDACTED]",
    ]);
    expect(store.drops("test")).toEqual({ log_truncated: 1 });
    let seen = "";
    while (!seen.includes("last ")) {
      const chunk = await live.read();
      if (chunk.done) break;
      seen += new TextDecoder().decode(chunk.value);
    }
    expect(seen).toContain("last [REDACTED]");
    expect(seen).not.toContain("secret");
    expect(seen).not.toContain("-long");
  } finally { stop.abort(); logs.close(); await store.close(); temp.cleanup(); }
});

test("fleet status flushes once with a live socket, preserves each scope and degrades when storage fails", async () => {
  const { collectStatus } = await import("./api");
  const { metric } = await import("../../config");
  const { spyOn } = await import("bun:test");
  const temp = tempDirectory(), store = new Telemetry(temp.dir, () => []);
  const records = Array.from({ length: 24 }, (_, i) => ({ name: `bench-${i}` }));
  try {
    await store.declareCustom("bench-0", { saves: metric.counter() });
    await store.declareCustom("bench-0", { saves: metric.counter({ unit: "files" }) });
    const socket = store.begin("bench-0", "GET", "/ws", "websocket");
    socket.headers(101);
    store.lifecycle("bench-0", "start");
    store.lifecycle("hidden", "private");
    const start = spyOn(store, "statusReader");
    const results = await collectStatus(store, records, new Set());
    expect(start).toHaveBeenCalledTimes(1);
    expect(results.size).toBe(24);
    expect(await store.customSummary("bench-0")).toEqual(results.get("bench-0")?.custom_metrics);
    expect(results.has("hidden")).toBe(false);
    expect(results.get("bench-0")).toMatchObject({
      custom_metrics: { count: 1, last_seen: expect.any(Number) },
      telemetry: {
        last_5m: { websocket: { handshakes: 1, starts: 1, sockets: 1, starts_per_s: 1 / 300 } },
        resources: { resident: null, source: null }, lifecycle: { event: "start" },
        now: { websocket: { open_sockets: 1 } }, historical_drops: {}, retained_losses: {}, cursor: null,
      },
    });
    expect(results.get("bench-23")).toMatchObject({
      custom_metrics: { count: 0, last_seen: null }, telemetry: { last_5m: {}, lifecycle: null, coverage: { from_ms: null, to_ms: null } },
    });
    socket.finish();
    await store.faultForTests("full");
    const unavailable = await collectStatus(store, [records[0]!], new Set());
    expect(unavailable.get("bench-0")?.telemetry).toMatchObject({ unavailable: true, last_5m: null, drops: { storage: expect.any(Number) } });
  } finally { await store.close(); temp.cleanup(); }
});

test("a full status queue leaves room for ingestion, declarations and deletion", async () => {
  const temp = tempDirectory();
  const store = new Telemetry(temp.dir, () => []);
  try {
    store.log("old", "gone", "stdout", "run");
    await store.query({ ...query("logs"), pebble: "old" });
    const status = store.statusReader();
    const reads = Array.from({ length: 16 }, () => status("test", false));
    await Bun.sleep(0);
    const declarations = Array.from({ length: 16 }, () => store.declareCustom("test", {}));
    store.forget("old");
    store.drop("test", "queue", 2);
    for (let i = 0; i < 256; i++) store.lifecycle("test", "spawn");
    store.drop("test", "queue");
    await Promise.all([...reads, ...declarations]);
    store.lifecycle("test", "exit");
    expect((await store.query(query("lifecycle"))).rows).toHaveLength(257);
    expect((await store.query({ ...query("logs"), pebble: "old" })).rows).toHaveLength(0);
    expect(store.drops("test")).toEqual({ queue: 3 });
    await store.close();
    const reopened = new Telemetry(temp.dir, () => []);
    try { expect((await reopened.query(query("lifecycle"))).historical_drops.queue).toBe(3); }
    finally { await reopened.close(); }
  } finally { await store.close(); temp.cleanup(); }
});

test("deletion during Worker restart runs before new logs under the same name", async () => {
  const temp = tempDirectory(), store = new Telemetry(temp.dir, () => []);
  try {
    store.log("test", "old", "stdout", "run");
    expect((await store.query(query("logs"))).rows).toHaveLength(1);
    await store.faultForTests("crash");
    await Bun.sleep(100);
    store.forget("test");
    store.protect("test", ["sensitive"]);
    await Bun.sleep(1250);
    store.log("test", "new sensitive", "stdout", "run2");
    const page = await store.query(query("logs"));
    expect(page.rows.map((row: any) => row.text)).toEqual(["new [REDACTED]"]);
  } finally { await store.close(); temp.cleanup(); }
});
