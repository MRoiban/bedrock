// Manual workload: bun packages/bedrock/test/footprint-bench.ts. Run from each checkout with the same TMPDIR.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon } from "../src/daemon";
import { AlertStore } from "../src/daemon/alerts/store";
import { setup } from "../src/daemon/config";
import { openDaemonDatabase } from "../src/daemon/db";
import { PebbleLogs } from "../src/daemon/logs";
import { Telemetry } from "../src/daemon/telemetry";
import { emptyRed, type Record as Sample, type Traffic } from "../src/daemon/telemetry/model";
import { RequestMetrics } from "../src/daemon/telemetry/requests";
import { TelemetryStore } from "../src/daemon/telemetry/store";

async function written() {
  // Linux counts bytes submitted to write calls, including the WAL, checkpoints and temporary files.
  const io = await readFile("/proc/self/io", "utf8").catch(() => "");
  const bytes = io.match(/^wchar:\s+(\d+)/m)?.[1];
  return bytes ? Number(bytes) : null;
}

async function measure(name: string, run: () => object | Promise<object>) {
  Bun.gc(true);
  const before = await written(), cpu = process.cpuUsage(), start = performance.now();
  const result = await run();
  const elapsed_ms = performance.now() - start, cost = process.cpuUsage(cpu), after = await written();
  console.log(JSON.stringify({ name, elapsed_ms, cpu_ms: (cost.user + cost.system) / 1000,
    write_bytes: before === null || after === null ? null : after - before, ...result }));
}

function requests(count: number) {
  const metrics = new RequestMetrics(() => {});
  for (let i = 0; i < count; i++) {
    const request = metrics.begin("notes", "GET", "/", "ordinary");
    request.headers(200); request.finish();
  }
  const completions = metrics.take().reduce((n, row) => n + row.value.completions, 0);
  if (completions !== count) throw new Error("Missing request completions");
  return { completions };
}

function sample(pebble: string, time: number, traffic: Traffic): Sample {
  const value = emptyRed();
  value.starts = value.completions = value.headers_success[1] = value.lifetime_success[2] = 1;
  value.inflight_ms = 10; value.inflight_peak = 1; value.gauge_at = time;
  value.headers_sum_s = value.headers_max_s = .006; value.lifetime_sum_s = value.lifetime_max_s = .011;
  return { kind: "metrics", pebble, time, traffic, value };
}

function replay(home: string, pebbles: number) {
  const path = join(home, `${pebbles}.sqlite`), store = new TelemetryStore(path);
  const start = Date.UTC(2026, 1, 1, 17), seconds = 420;
  let dropped = 0, rows = 0;
  try {
    for (let tick = 0; tick < seconds; tick++) {
      const now = start + tick * 1000;
      dropped += store.write(Array.from({ length: pebbles }, (_, i) => sample(`bench-${i}`, now, "ordinary")), now).length;
    }
    rows = store.db.query<{ n: number }, []>("SELECT count(*) n FROM records").get()!.n;
    if (dropped || rows !== 310 * pebbles) throw new Error(`Unexpected telemetry retention: ${rows} rows, ${dropped} drops`);
  } finally { store.close(); }
  return { pebbles, seconds, rows, dropped, db_bytes: Bun.file(path).size };
}

async function status(home: string) {
  await setup(home, "localhost", undefined, 0);
  const db = await openDaemonDatabase(home);
  const store = new TelemetryStore(join(home, "observability.sqlite"));
  const names = Array.from({ length: 6 }, (_, i) => `bench-${i}`);
  const classes: Traffic[] = ["ordinary", "stream", "websocket", "control"];
  const now = Date.now(), records: Sample[] = [];
  try {
    for (const name of names) {
      // No running child, so this measures history and the status API independently of health probes.
      db.save({ name, release: join(home, "pebbles", name, "releases/r1"), previous_release: null, status: "stopped" });
      for (let i = 0; i < 270; i++) for (const traffic of classes) records.push(sample(name, now - i * 1000, traffic));
    }
    while (records.length) if (store.write(records.splice(0, 256), now).length) throw new Error("Failed to seed status");
  } finally { store.close(); db.close(); }
  const daemon = await startDaemon({ home });
  try {
    const token = (await Bun.file(join(home, "admin-token")).text()).trim();
    async function read() {
      const response = await fetch(new URL("/api/status", daemon.server.url), {
        headers: { host: "bedrock.localhost", authorization: `Bearer ${token}` },
      });
      const { value } = await response.json();
      if (!response.ok || value.pebbles.length !== names.length) throw new Error("Missing pebbles");
      for (const { telemetry } of value.pebbles) for (const traffic of classes) {
        if (telemetry.last_5m?.[traffic]?.completions !== 270) throw new Error("Incomplete status window");
      }
    }
    await read();
    await measure("status", async () => {
      for (let i = 0; i < 20; i++) await read();
      return { requests: 20, pebbles: names.length, rows_per_pebble: 1080 };
    });
  } finally { await daemon.stop(); }
}

async function pipe(home: string) {
  // Disable storage to isolate decoding, redaction, line limits and yielding on the daemon thread.
  const store = new Telemetry(home, () => [], false);
  const logs = new PebbleLogs(home, "notes", undefined, undefined, undefined, undefined, undefined, undefined, { store, name: "notes" });
  logs.protect(["private-é-secret", "another sample value", "longer sample secret"]);
  const chunk = new TextEncoder().encode(("important message ".repeat(5) + " private-é-secret\n").repeat(500));
  try {
    await measure("pipe", async () => {
      await logs.pump(new ReadableStream({ start(controller) {
        for (let i = 0; i < 200; i++) controller.enqueue(chunk);
        controller.close();
      } }));
      const accepted = store.logWatermark().sequence, limited = store.drops("notes").log_rate ?? 0;
      if (accepted + limited !== 100000) throw new Error("Missing pipe lines");
      return { accepted, limited };
    });
  } finally { logs.close(); await store.close(); }
}

const home = await mkdtemp(join(tmpdir(), "bedrock-footprint-"));
try {
  requests(50000);
  await measure("observe", () => requests(200000));
  for (const n of [1, 6, 24]) await measure("writer", () => replay(home, n));
  const alerts = new AlertStore(join(home, "prune.sqlite"), "localhost");
  try {
    alerts.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50000)
      INSERT INTO runs(run,pebble,job,state,at,scheduled,pending) SELECT i,'notes','sweep','succeeded',${Date.now()},${Date.now()},0 FROM n`);
    await measure("prune", () => {
      for (let i = 0; i < 50; i++) alerts.prune();
      return { passes: 50, records: 50000 };
    });
  } finally { alerts.close(); }
  await pipe(home);
  await status(home);
} finally { await rm(home, { recursive: true, force: true }); }
