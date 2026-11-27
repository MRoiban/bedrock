import { expect, test } from "bun:test";
import { definePebble, metric, query, type FunctionContext } from "../config";
import type { Client } from "../client";
import { cleanSample, validateMetrics } from "./declarations";
const declarations = { exports: metric.counter(), queue: metric.gauge(), latency: metric.timing({ source: "client", labels: { page: ["home", "editor"] } }) };
const pebble = definePebble({ name: "sample", metrics: declarations });
function types(client: Client<typeof pebble>, ctx: FunctionContext<{}, typeof declarations>) {
  client.metrics.latency.record(10, { page: "home" }); ctx.metrics.exports.add(); ctx.metrics.queue.set(1);
  // @ts-expect-error Server-only metric.
  client.metrics.exports.add();
  // @ts-expect-error Literal dimensions only.
  client.metrics.latency.record(1, { page: "unknown" });
  // @ts-expect-error Labels are required.
  client.metrics.latency.record(1);
  // @ts-expect-error Wrong method.
  ctx.metrics.queue.record(1);
  // @ts-expect-error Client-only metric.
  ctx.metrics.latency.record(1, { page: "home" });
}
void types;
const typedQuery = query((ctx: FunctionContext<{}, typeof declarations>) => { ctx.metrics.exports.add(); return 1; });
void typedQuery;
test("custom declarations validate kind, names, dimensions, text and limits", () => {
  expect(pebble.metrics).toEqual(declarations);
  for (const metrics of [null, [], { Bad: metric.counter() }, { a: { kind: "other" } }, { a: metric.counter({ label: "x".repeat(65) }) }, { a: metric.counter({ description: "x".repeat(201) }) }, { a: metric.counter({ unit: "x".repeat(17) }) }, { a: { kind: "timing", unit: "hours" } }, { a: { kind: "counter", source: "both" } }, { a: metric.counter({ labels: { "bad key": ["x"] } }) }, { a: metric.counter({ labels: { x: ["bad value"] } }) }, { a: metric.counter({ labels: { x: ["a", "a"] } }) }, { a: metric.counter({ labels: { x: [], y: ["b"] } }) }, { a: metric.counter({ labels: { x: Array.from({ length: 17 }, (_, i) => `v${i}`) } }) }, { a: metric.counter({ labels: { x: ["a"], y: ["b"], z: ["c"] } }) }, Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`m${i}`, metric.counter()]))]) {
    expect(() => validateMetrics(metrics)).toThrow(expect.objectContaining({ code: "INVALID_METRIC" }));
  }
  expect(cleanSample({ m: "latency", op: "record", v: Infinity, l: { page: "home" } }, declarations, "client")).toBeNull();
  expect(cleanSample({ m: "latency", op: "record", v: 1, l: { page: "unknown" } }, declarations, "client")).toBeNull();
  expect(cleanSample({ m: "queue", op: "set", v: 1 }, declarations, "client")).toBeNull();
});
