import { cleanSample, invalidMetric, reportingHandle, type MetricMap } from "../metrics/declarations";
import { mergeMetric, sampleValue, type MetricValue } from "../metrics/aggregate";
export function serverMetrics(definitions: MetricMap = {}, send = (message: object) => { if (!process.send) throw new Error("IPC unavailable"); process.send(message); }) {
  let pending = new Map<string, { m: string; l: Record<string, string>; time: number; value: MetricValue }>();
  let drops = 0;
  function flush() {
    if (!pending.size && !drops) return;
    const samples = [...pending.values()]; pending = new Map();
    try { send({ op: "metrics.capture", samples, drops, definitions }); drops = 0; } catch { drops += samples.reduce((n, sample) => n + sample.value.count, 0); }
  }
  const timer = Object.keys(definitions).length ? setInterval(flush, 1000) : undefined;
  timer?.unref();
  return { handle: reportingHandle((m, op, v, l) => {
    const sample = cleanSample({ m, op, v, l }, definitions, "server"); if (!sample) throw invalidMetric();
    const time = Math.floor(Date.now() / 60000) * 60000, key = JSON.stringify([time, m, sample.l]);
    const old = pending.get(key);
    if (!old && pending.size >= 8192) { drops++; return; }
    const value = sampleValue(definitions[m]!, sample, Date.now());
    pending.set(key, { m, l: sample.l!, time, value: old ? mergeMetric(old.value, value) : value });
  }), flush, close() { clearInterval(timer); flush(); } };
}
