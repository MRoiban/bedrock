import { createHash } from "node:crypto";
import { cleanSample, normalized, type MetricMap, type MetricDefinition } from "../../metrics/declarations";
import { mergeMetric, sampleValue, type MetricValue } from "../../metrics/aggregate";
export function metricVersion(d: MetricDefinition) {
  const labels = Object.entries(d.labels ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...v].sort()]);
  return createHash("sha256").update(JSON.stringify([d.kind, d.unit ?? (d.kind === "timing" ? "ms" : ""), labels, d.source ?? "server"])).digest("hex").slice(0, 12);
}
export interface CustomRecord { kind: "custom"; pebble: string; time: number; definition: ReturnType<typeof normalized>; version: string; labels: Record<string, string>; value: MetricValue }
export class CustomMetrics {
  private pending = new Map<string, CustomRecord>();
  private rates = new Map<string, { minute: number; count: number }>();
  constructor(private drop: (pebble: string, reason: string, count?: number) => void) {}
  private add(pebble: string, name: string, d: MetricDefinition, labels: Record<string, string>, value: MetricValue, time = Date.now()) {
    const record: CustomRecord = { kind: "custom", pebble, time: Math.floor(time / 60000) * 60000, definition: normalized(name, d), version: metricVersion(d), labels, value };
    const key = JSON.stringify([pebble, name, record.version, labels, record.time]), old = this.pending.get(key);
    if (!old && this.pending.size >= 8192) { this.drop(pebble, "custom_aggregate"); return; }
    if (old) record.value = mergeMetric(old.value, value);
    this.pending.set(key, record);
  }
  browser(pebble: string, definitions: MetricMap, samples: unknown[]) {
    const minute = Math.floor(Date.now() / 60000);
    let rate = this.rates.get(pebble);
    if (rate?.minute !== minute) { rate = { minute, count: 0 }; this.rates.set(pebble, rate); }
    if (rate!.count + samples.length > 600) { this.drop(pebble, "custom_rate", samples.length); return null; }
    rate!.count += samples.length;
    let accepted = 0;
    for (const raw of samples) {
      const sample = cleanSample(raw, definitions, "client", true);
      if (!sample) { this.drop(pebble, "custom_invalid"); continue; }
      this.add(pebble, sample.m, definitions[sample.m]!, sample.l!, sampleValue(definitions[sample.m]!, sample, Date.now())); accepted++;
    }
    return accepted;
  }
  server(pebble: string, definitions: MetricMap, input: unknown, drops: unknown = 0) {
    if (typeof drops === "number" && Number.isSafeInteger(drops) && drops > 0) this.drop(pebble, "custom_ipc", drops);
    if (!Array.isArray(input) || input.length > 8192) { this.drop(pebble, "custom_invalid"); return; }
    for (const raw of input) {
      const d = raw && Object.hasOwn(definitions, raw.m) ? definitions[raw.m] : undefined;
      const op = d && { counter: "add", gauge: "set", timing: "record" }[d.kind];
      const sample = cleanSample({ m: raw?.m, op, v: 1, l: raw?.l }, definitions, "server");
      const v = raw?.value as MetricValue | undefined;
      const valid = v && Number.isSafeInteger(v.count) && v.count > 0 && Object.values(v).every(n => Array.isArray(n) ? n.length === 15 && n.every(x => Number.isSafeInteger(x) && x >= 0) : typeof n === "number" && Number.isFinite(n));
      if (!sample || !valid || !Number.isSafeInteger(raw.time) || raw.time < 0 || (d!.kind === "timing" ? !v.hist || v.sum_s === undefined || v.max_s === undefined : v.sum === undefined || d!.kind === "gauge" && [v.min, v.max, v.last, v.last_at].some(n => n === undefined))) { this.drop(pebble, "custom_invalid"); continue; }
      this.add(pebble, sample.m, d!, sample.l!, v, raw.time);
    }
  }
  take(): CustomRecord[] { const values = [...this.pending.values()]; this.pending.clear(); return values; }
  forget(pebble: string) { for (const [k, v] of this.pending) if (v.pebble === pebble) this.pending.delete(k); this.rates.delete(pebble); }
}
