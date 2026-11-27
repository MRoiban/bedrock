import { expect, spyOn, test } from "bun:test";
import { fakeBrowser } from "./browser-fake";
import type { Browser } from "./browser";
import { browserMetrics } from "./metrics";
const drain = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
test("browser metrics validate locally, batch at fifty or five seconds, beacon and pause on 429", async () => {
  const env = fakeBrowser("release"), original = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const calls: { url: string; init?: RequestInit }[] = [], beacons: string[] = [];
  let limited = false;
  globalThis.fetch = (async (url: any, init?: RequestInit) => { calls.push({ url: String(url), ...(init ? { init } : {}) }); return limited ? new Response(null, { status: 429, headers: { "retry-after": "60" } }) : Response.json({ ok: true, value: { accepted: JSON.parse(String(init?.body)).samples.length } }, { status: 202 }); }) as typeof fetch;
  globalThis.setTimeout = env.window.setTimeout; globalThis.clearTimeout = env.window.clearTimeout;
  Object.assign(env.window.location, { origin: "https://pebble.test" });
  (env.window.navigator as any).sendBeacon = (_url: string | URL, body: any) => { beacons.push(String(body)); return true; };
  const browser = { window: env.window, document: env.document } as unknown as Browser;
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const metrics = browserMetrics(browser, new URL("https://pebble.test"));
  try {
    metrics.handle.clicks!.add(Infinity); metrics.handle["Bad-Name"]!.add(); metrics.handle.first_open!.record(1, { page: "x".repeat(33) });
    expect(warn).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 50; i++) metrics.handle.clicks!.add();
    await drain();
    const sent = calls.filter(c => c.init?.method === "POST"); expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!.init!.body as string).samples).toHaveLength(50);
    expect(sent[0]!.init).toMatchObject({ credentials: "same-origin", keepalive: true, headers: { "content-type": "text/plain" } });
    metrics.handle.first_open!.record(20, { page: "home" }); env.clock.advance(4999); await drain(); expect(calls.filter(c => c.init?.method === "POST")).toHaveLength(1);
    env.clock.advance(1); await drain(); expect(calls.filter(c => c.init?.method === "POST")).toHaveLength(2);
    metrics.handle.clicks!.add(); env.window.emit("pagehide"); await drain(); expect(beacons).toHaveLength(1);
    limited = true; for (let i = 0; i < 50; i++) metrics.handle.clicks!.add(); await drain();
    metrics.handle.clicks!.add(); env.clock.advance(5000); await drain(); expect(calls.filter(c => c.init?.method === "POST")).toHaveLength(3);
  } finally { metrics.close(); warn.mockRestore(); Object.assign(globalThis, original); }
  expect(env.window.listenerCount()).toBe(0);
});

test("browser metrics warn once when the daemon rejects undeclared samples", async () => {
  const env = fakeBrowser("release"), original = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  globalThis.fetch = (async () => Response.json({ ok: true, value: { accepted: 0 } }, { status: 202 })) as unknown as typeof fetch;
  globalThis.setTimeout = env.window.setTimeout; globalThis.clearTimeout = env.window.clearTimeout;
  Object.assign(env.window.location, { origin: "https://pebble.test" });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const metrics = browserMetrics({ window: env.window, document: env.document } as unknown as Browser, new URL("https://pebble.test"));
  try {
    metrics.handle.unknown!.add(); env.clock.advance(5000); await drain();
    metrics.handle.unknown!.add(); env.clock.advance(5000); await drain();
    expect(warn).toHaveBeenCalledTimes(1);
  } finally { metrics.close(); warn.mockRestore(); Object.assign(globalThis, original); }
});

test("non-browser and cross-origin metric handles never report", async () => {
  const env = fakeBrowser("release"), fetch = spyOn(globalThis, "fetch");
  const headless = browserMetrics(undefined, new URL("https://pebble.test"));
  const cross = browserMetrics({ window: env.window } as unknown as Browser, new URL("https://other.test"));
  try { headless.handle.clicks!.add(); cross.handle.clicks!.add(); await drain(); expect(fetch).not.toHaveBeenCalled(); }
  finally { headless.close(); cross.close(); fetch.mockRestore(); }
});
