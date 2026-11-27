import { expect, test } from "bun:test";
import { join } from "node:path";
import { tempDirectory } from "../../../test/helpers";
import { metric } from "../../config";
import { serverMetrics } from "../../runtime/metrics";
import { CustomMetrics, metricVersion } from "./custom";
import { TelemetryStore } from "./store";
import { budgets, type Query } from "./model";
const definitions = { exports: metric.counter({ unit: "exports" }), queue: metric.gauge(), latency: metric.timing({ unit: "ms" }) };
const query = (extra: Partial<Query> = {}): Query => ({ kind: "custom", pebble: "sample", from: 0, to: Date.now(), step: 60, limit: 1000, definitions, ...extra });

test("server reports aggregate before IPC, reject invalid calls and roll up all kinds without raw samples", () => {
  const temp = tempDirectory(), store = new TelemetryStore(join(temp.dir, "observability.sqlite"));
  const custom = new CustomMetrics(() => {});
  const reporter = serverMetrics(definitions, message => { const m = message as any; custom.server("sample", definitions, m.samples); });
  try {
    reporter.handle.exports!.add(2); reporter.handle.exports!.add();
    reporter.handle.queue!.set(8); reporter.handle.queue!.set(2);
    reporter.handle.latency!.record(10); reporter.handle.latency!.record(1000);
    for (const call of [() => reporter.handle.unknown!.add(), () => reporter.handle.queue!.add(), () => reporter.handle.exports!.add(Infinity), () => reporter.handle.exports!.add(1, { page: "x" })]) expect(call).toThrow(expect.objectContaining({ code: "INVALID_METRIC" }));
    reporter.flush(); const records = custom.take(); expect(records).toHaveLength(3);
    const now = Date.now(); store.write(records, now);
    for (const step of [60, 3600, 86400]) {
      const rows = store.query(query({ step })).rows;
      expect(rows).toHaveLength(3);
      expect(rows.find((r: any) => r.metric === "exports").value).toEqual({ count: 2, sum: 3 });
      expect(rows.find((r: any) => r.metric === "queue").value).toMatchObject({ count: 2, sum: 10, min: 2, max: 8, last: 2 });
      expect(rows.find((r: any) => r.metric === "latency")).toMatchObject({ value: { count: 2, sum_s: 1.01, max_s: 1 }, p50: { lower: .005, upper: .01, unit: "s", count: 2 }, p95: { lower: .75, upper: 1, unit: "s", count: 2 } });
    }
    store.write(records.map(r => ({ ...r, time: now - 60000 })), now);
    const daily = store.query(query({ step: 86400 })).rows;
    expect(daily.filter((r: any) => r.metric === "exports").reduce((n: number, r: any) => n + r.value.sum, 0)).toBe(6);
    expect(daily.filter((r: any) => r.metric === "latency").reduce((n: number, r: any) => n + r.value.count, 0)).toBe(4);
    const gauge = records.find(r => r.kind === "custom" && r.definition.name === "queue")!;
    if (gauge.kind !== "custom") throw new Error("Expected custom record");
    store.write([{ ...gauge, time: now - 3600000, value: { count: 1, sum: 99, min: 99, max: 99, last: 99, last_at: now - 3600000 } }], now);
    const latest = store.query(query({ step: 86400 })).rows.filter((r: any) => r.metric === "queue").sort((a: any, b: any) => b.time - a.time)[0];
    expect(latest.value.last).toBe(2);
    expect(store.db.query("SELECT 1 FROM records WHERE kind='custom' AND step<60").get()).toBeNull();
  } finally { reporter.close(); store.close(); temp.cleanup(); }
});

test("custom definitions split on semantic changes, preserve history and use latest presentation", () => {
  const temp = tempDirectory(), store = new TelemetryStore(join(temp.dir, "observability.sqlite"));
  try {
    const now = Date.now(), custom = new CustomMetrics(() => {});
    const old = { latency: metric.timing({ source: "client" }) }, current = { latency: metric.timing({ source: "client", unit: "s" }) };
    custom.browser("sample", old, [{ m: "latency", op: "record", v: 1 }]); store.write(custom.take(), now);
    custom.browser("sample", current, [{ m: "latency", op: "record", v: 1 }]); store.write(custom.take(), now);
    store.declareCustom("sample", { latency: { ...current.latency, label: "Latest label" } });
    const result: any = store.query(query({ definitions: { latency: { ...current.latency, label: "Latest label" } } }));
    expect(result.definitions).toHaveLength(2); expect(result.definitions.filter((d: any) => d.current)).toHaveLength(1);
    expect(result.definitions.find((d: any) => d.current).label).toBe("Latest label"); expect(result.rows).toHaveLength(2);
    expect(metricVersion(metric.counter())).not.toBe(metricVersion(metric.gauge()));
    expect(metricVersion(metric.counter({ labels: { page: ["home"] } }))).not.toBe(metricVersion(metric.counter({ labels: { page: ["home", "editor"] } })));
    expect(metricVersion(metric.counter({ labels: { page: ["home", "editor"] } }))).toBe(metricVersion(metric.counter({ label: "changed", labels: { page: ["editor", "home"] } })));
    expect(metricVersion(metric.counter())).not.toBe(metricVersion(metric.counter({ source: "client" })));
    const page = store.query(query({ limit: 1 })); expect(page.cursor).toBeTruthy();
    expect(store.query(query({ cursor: Number(Buffer.from(page.cursor!, "base64url").toString().slice(3)) })).rows).toHaveLength(1);
    let removed; do { removed = store.purge("sample", Infinity); } while (removed);
    expect((store.query(query()) as any).definitions).toEqual([]); expect(store.query(query()).rows).toEqual([]);
  } finally { store.close(); temp.cleanup(); }
});

test("custom retention independently expires minute, hour and day rows", () => {
  const temp = tempDirectory(), store = new TelemetryStore(join(temp.dir, "observability.sqlite"));
  try {
    const now = Date.now(), custom = new CustomMetrics(() => {});
    custom.browser("sample", { latency: metric.timing({ source: "client" }) }, [{ m: "latency", op: "record", v: 100 }]);
    const records = custom.take(); store.write(records, now);
    for (const [days, steps] of [[8, [3600, 86400]], [91, [86400]], [366, []]] as const) {
      store.write([], now + days * 86400000);
      expect(store.db.query<{ step: number }, []>("SELECT DISTINCT step FROM records WHERE kind='custom' ORDER BY step").all().map(r => r.step)).toEqual([...steps]);
    }
    expect((store.query(query()) as any).definitions).toEqual([]);
  } finally { store.close(); temp.cleanup(); }
});

test("custom budgets evict oldest globally and per pebble, count evictions, and account definitions", () => {
  const temp = tempDirectory(), store = new TelemetryStore(join(temp.dir, "observability.sqlite"), { ...budgets, custom: 10000 });
  try {
    const now = Date.now(), custom = new CustomMetrics(() => {});
    custom.browser("sample", { latency: metric.timing({ source: "client" }) }, [{ m: "latency", op: "record", v: 100 }]);
    const record = custom.take()[0]!;
    for (let i = 0; i < 50; i++) store.write([{ ...record, pebble: i % 2 ? "other" : "sample", time: now - (50 - i) * 86400000 }], now);
    const used = store.db.query<{ bytes: number }, []>("SELECT bytes FROM accounting WHERE kind='custom'").get()!.bytes;
    expect(used).toBeLessThanOrEqual(10000);
    expect(store.db.query<{ count: number }, []>("SELECT sum(count) AS count FROM losses WHERE reason='custom_budget_evicted'").get()!.count).toBeGreaterThan(0);
    // Inflate existing row charges to exercise the fixed 8 MiB cap without allocating 8 MiB payloads.
    store.db.query("UPDATE records SET bytes=3000000 WHERE kind='custom' AND pebble='sample'").run();
    (store.limits as { custom: number }).custom = budgets.custom;
    store.write([{ ...record, time: now }], now);
    expect(store.db.query<{ bytes: number }, []>("SELECT sum(bytes) AS bytes FROM records WHERE kind='custom' AND pebble='sample'").get()!.bytes).toBeLessThanOrEqual(8 * 1024 ** 2);
  } finally { store.close(); temp.cleanup(); }
});


test("child IPC loss counts lost observations and carries them on recovery", () => {
  let failed = true;
  const messages: any[] = [];
  const reporter = serverMetrics(definitions, message => { if (failed) throw new Error("Disconnected"); messages.push(message); });
  try {
    reporter.handle.exports!.add(); reporter.handle.exports!.add(); reporter.flush();
    failed = false; reporter.handle.exports!.add(); reporter.flush();
    expect(messages[0].drops).toBe(2);
    const losses: any[] = [], custom = new CustomMetrics((...args) => losses.push(args));
    custom.server("sample", definitions, messages[0].samples, messages[0].drops);
    expect(losses).toEqual([["sample", "custom_ipc", 2]]);
    expect(custom.take()[0]?.value).toEqual({ count: 1, sum: 1 });
  } finally { reporter.close(); }
});


test("delayed child aggregates retain their original minute instead of dropping on delivery", () => {
  const drops: any[] = [], custom = new CustomMetrics((...args) => drops.push(args));
  const time = Math.floor((Date.now() - 3600000) / 60000) * 60000;
  custom.server("sample", definitions, [{ m: "exports", l: {}, time, value: { count: 2, sum: 3 } }]);
  expect(drops).toEqual([]);
  expect(custom.take()[0]).toMatchObject({ time, value: { count: 2, sum: 3 } });
});
