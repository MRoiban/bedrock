import { expect, spyOn, test } from "bun:test";
import { packRed, unpackRed } from "./encoding";
import { bounds, emptyRed, mergeRed, observe, type Traffic } from "./model";
import { RequestMetrics } from "./requests";

test("sparse storage preserves histogram boundaries, signed corrections and old fields", () => {
  const value = emptyRed();
  value.gauge_at = 100;
  expect(packRed(value, true)).toBe("[]");
  value.starts = -1;
  value.inflight_ms = -100;
  for (const bound of bounds) observe(value.headers_success, bound);
  observe(value.headers_success, 60);
  expect(value.headers_success).toEqual(Array(15).fill(1));
  expect(unpackRed(packRed(value))).toEqual(value);
  expect(packRed({ starts: 3 } as typeof value)).toBe("[0,3]");
});

test("in-flight gauges and peaks survive a flush in the same second without mutating earlier batches", () => {
  let now = 1000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const metrics = new RequestMetrics(() => {});
    const first = metrics.begin("a", "GET", "/", "ordinary");
    now += 10;
    const second = metrics.begin("a", "GET", "/", "ordinary");
    now += 10;
    const sent = metrics.take();
    expect(sent[0]!.value).toMatchObject({ starts: 2, inflight: 2, inflight_peak: 2, inflight_ms: 30 });
    now += 10;
    first.headers(200); first.finish(); first.finish();
    now += 20;
    second.headers(500); second.finish();
    const [later] = metrics.take();
    expect(sent[0]!.value.inflight).toBe(2);
    expect(later!.value).toMatchObject({ starts: 0, completions: 2, failures: 1, inflight: 0, inflight_peak: 2, inflight_ms: 40 });
    expect(metrics.take()).toEqual([]);
  } finally { clock.mockRestore(); }
});

test("a late stream classification transfers its start and elapsed time, including seconds already flushed", () => {
  let now = 1850;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const metrics = new RequestMetrics(() => {});
    const request = metrics.begin("a", "GET", "/", "ordinary");
    const socket = metrics.begin("a", "GET", "/ws", "websocket");
    now = 1900; socket.headers(101);
    now = 2100;
    const first = metrics.take();
    now = 2800; request.headers(200, true);
    now = 3300; socket.finish(); request.finish();
    const rows = first.concat(metrics.take());
    const total = (traffic: Traffic) => rows.filter(row => row.traffic === traffic).reduce((sum, row) => mergeRed(sum, row.value), emptyRed());
    expect(total("ordinary")).toMatchObject({ starts: 0, completions: 0, inflight_ms: 0, inflight: 0 });
    expect(total("stream")).toMatchObject({ starts: 1, completions: 1, inflight_ms: 1450, inflight: 0 });
    expect(total("websocket")).toMatchObject({ handshakes: 1, starts: 1, completions: 1, sockets: 0, socket_ms: 1400, sockets_peak: 1 });
  } finally { clock.mockRestore(); }
});
