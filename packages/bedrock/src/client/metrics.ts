import type { Browser } from "./browser";
import { metricName, reportingHandle, type Sample } from "../metrics/declarations";
export function browserMetrics(browser: Browser | undefined, base: URL) {
  const disabled = !browser || base.origin !== browser.window.location.origin;
  const nativeFetch = globalThis.fetch.bind(globalThis), endpoint = new URL("/_bedrock/metrics", base);
  let queue: Sample[] = [], pause = 0, closed = false, warned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function warn() { if (!warned) { warned = true; console.warn("INVALID_METRIC: use declared client metrics, methods and literal labels with finite values."); } }
  async function flush(beacon = false) {
    if (closed || !queue.length || Date.now() < pause) return;
    const samples = queue.splice(0, 50);
    // Long declared dimensions can fill the byte limit before the sample limit.
    const batches: Sample[][] = [[]];
    for (const sample of samples) {
      let batch = batches.at(-1)!;
      if (new TextEncoder().encode(JSON.stringify({ v: 1, samples: [...batch, sample] })).length > 16384) { batch = []; batches.push(batch); }
      batch.push(sample);
    }
    for (const batch of batches) {
      const body = JSON.stringify({ v: 1, samples: batch });
      try { if (beacon && browser?.window.navigator.sendBeacon(endpoint.href, body)) continue; } catch {}
      try {
        const r = await nativeFetch(endpoint, { method: "POST", body, headers: { "content-type": "text/plain" }, credentials: "same-origin", keepalive: true, signal: AbortSignal.timeout(5000) });
        if (r.status === 429) { pause = Date.now() + Math.min(3600, Math.max(1, Number(r.headers.get("retry-after")) || 60)) * 1000; queue = []; break; }
        // The daemon holds the declarations, so it is the one that can say a sample was undeclared.
        if (r.status === 202 && (await r.json().catch(() => null))?.value?.accepted < batch.length) warn();
      } catch { /* Metrics are disposable; transport failures drop the batch. */ }
    }
  }
  const pagehide = () => { void flush(true); };
  if (!disabled) browser!.window.addEventListener("pagehide", pagehide);
  return { handle: reportingHandle((m, op, v, l) => {
    if (disabled || closed || Date.now() < pause) return;
    const raw = { m, op, v, ...(l ? { l } : {}) };
    if (!metricName.test(m) || !Number.isFinite(v) || !["add", "set", "record"].includes(op) || l && (typeof l !== "object" || Object.keys(l).length > 2 || Object.entries(l).some(([k, value]) => k.length > 32 || typeof value !== "string" || value.length > 32))) { warn(); return; }
    if (queue.length >= 50) return;
    queue.push(raw);
    if (queue.length >= 50) { clearTimeout(timer); timer = undefined; void flush(); }
    else if (!timer) timer = setTimeout(() => { timer = undefined; void flush(); }, 5000);
  }), close() { void flush(true); closed = true; clearTimeout(timer); browser?.window.removeEventListener("pagehide", pagehide); } };
}
