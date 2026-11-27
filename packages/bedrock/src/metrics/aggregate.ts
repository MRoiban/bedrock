import { histogram, observe } from "../daemon/telemetry/model";
import type { MetricDefinition, Sample } from "./declarations";
export interface MetricValue { count: number; sum?: number; min?: number; max?: number; last?: number; last_at?: number; hist?: number[]; sum_s?: number; max_s?: number }
export function sampleValue(d: MetricDefinition, sample: Sample, time: number): MetricValue {
  if (d.kind === "counter") return { count: 1, sum: sample.v };
  if (d.kind === "gauge") return { count: 1, sum: sample.v, min: sample.v, max: sample.v, last: sample.v, last_at: time };
  const seconds = sample.v / (d.unit === "s" ? 1 : 1000), hist = histogram(); observe(hist, seconds);
  return { count: 1, hist, sum_s: seconds, max_s: seconds };
}
export function mergeMetric(a: MetricValue, b: MetricValue): MetricValue {
  const value = { ...a, count: a.count + b.count };
  if (a.hist && b.hist) { value.hist = a.hist.map((n, i) => n + b.hist![i]!); value.sum_s = a.sum_s! + b.sum_s!; value.max_s = Math.max(a.max_s!, b.max_s!); }
  else {
    value.sum = a.sum! + b.sum!;
    if (a.last_at !== undefined && b.last_at !== undefined) {
      value.min = Math.min(a.min!, b.min!); value.max = Math.max(a.max!, b.max!);
      if (b.last_at >= a.last_at) { value.last = b.last!; value.last_at = b.last_at; }
    }
  }
  return value;
}
