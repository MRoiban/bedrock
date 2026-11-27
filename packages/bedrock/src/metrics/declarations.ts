import { BedrockError } from "../error";
export type MetricKind = "counter" | "gauge" | "timing";
export interface MetricOptions {
  label?: string;
  description?: string;
  unit?: string;
  labels?: Readonly<Record<string, readonly string[]>>;
  source?: "server" | "client";
}
export type MetricDefinition<K extends MetricKind = MetricKind> = MetricOptions & { readonly kind: K };
export type MetricMap = Readonly<Record<string, MetricDefinition>>;
export type MetricLabels<D extends MetricDefinition> = D extends { labels: infer L extends Record<string, readonly string[]> } ? { [K in keyof L]: L[K][number] } : Record<string, never>;
type Arguments<D extends MetricDefinition> = D extends { labels: Record<string, readonly string[]> } ? [value: number | undefined, labels: MetricLabels<D>] : [value?: number, labels?: MetricLabels<D>];
export type MetricHandle<D extends MetricDefinition> = D["kind"] extends "counter" ? { add(...args: Arguments<D>): void }
  : D["kind"] extends "gauge" ? { set(value: number, ...labels: D extends { labels: Record<string, readonly string[]> } ? [MetricLabels<D>] : [MetricLabels<D>?]): void }
  : { record(value: number, ...labels: D extends { labels: Record<string, readonly string[]> } ? [MetricLabels<D>] : [MetricLabels<D>?]): void };
export type Metrics<M extends MetricMap, Source extends "client" | "server"> = { [K in keyof M as M[K] extends { source: "client" } ? Source extends "client" ? K : never : Source extends "server" ? K : never]: MetricHandle<M[K]> };
export type AnyMetrics = Record<string, { add(value?: number, labels?: Record<string, string>): void; set(value: number, labels?: Record<string, string>): void; record(value: number, labels?: Record<string, string>): void }>;
export const metric = {
  counter: <const O extends MetricOptions = {}>(options: O = {} as O) => ({ ...options, kind: "counter" as const }),
  gauge: <const O extends MetricOptions = {}>(options: O = {} as O) => ({ ...options, kind: "gauge" as const }),
  timing: <const O extends Omit<MetricOptions, "unit"> & { unit?: "ms" | "s" } = {}>(options: O = {} as O) => ({ ...options, kind: "timing" as const }),
};
export const invalidMetric = () => new BedrockError("INVALID_METRIC", "Invalid metric declaration or report.", "Use declared metric names, methods and literal label values, and finite numeric values.");
export const metricName = /^[a-z][a-z0-9_]{0,47}$/;
const dimension = /^[a-z0-9][a-z0-9_.-]{0,31}$/;
const plain = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
export function validateMetrics(value: unknown): asserts value is MetricMap | undefined {
  if (value === undefined) return;
  if (!plain(value) || Object.keys(value).length > 16) throw invalidMetric();
  for (const [name, d] of Object.entries(value)) {
    if (!metricName.test(name) || !plain(d) || !["counter", "gauge", "timing"].includes(d.kind)) throw invalidMetric();
    for (const [key, limit] of [["label", 64], ["description", 200], ["unit", 16]] as const) if (d[key] !== undefined && (typeof d[key] !== "string" || d[key].length > limit)) throw invalidMetric();
    if (d.source !== undefined && !["client", "server"].includes(d.source) || d.kind === "timing" && d.unit !== undefined && !["ms", "s"].includes(d.unit)) throw invalidMetric();
    if (d.labels !== undefined) {
      if (!plain(d.labels) || Object.keys(d.labels).length > 2) throw invalidMetric();
      for (const [key, values] of Object.entries(d.labels)) if (!dimension.test(key) || !Array.isArray(values) || !values.length || values.length > 16 || new Set(values).size !== values.length || values.some(v => typeof v !== "string" || !dimension.test(v))) throw invalidMetric();
    }
  }
}
export function normalized(name: string, d: MetricDefinition) {
  return { name, kind: d.kind, unit: d.unit ?? (d.kind === "timing" ? "ms" : ""), label: d.label ?? name, description: d.description ?? "", labels: d.labels ?? {}, source: d.source ?? "server" };
}
export interface Sample { m: string; l?: Record<string, string>; v: number; op: "add" | "set" | "record" }
export function cleanSample(input: unknown, definitions: MetricMap, source: "client" | "server", clamp = false): Sample | null {
  if (!plain(input) || typeof input.m !== "string" || !Object.hasOwn(definitions, input.m)) return null;
  const d = definitions[input.m]!;
  if ((d.source ?? "server") !== source || input.op !== ({ counter: "add", gauge: "set", timing: "record" }[d.kind]) || typeof input.v !== "number" || !Number.isFinite(input.v)) return null;
  const labels = input.l ?? {};
  if (!plain(labels) || Object.keys(labels).length !== Object.keys(d.labels ?? {}).length || Object.entries(labels).some(([k, v]) => !Object.hasOwn(d.labels ?? {}, k) || !d.labels![k]!.includes(v))) return null;
  let v = input.v;
  if (clamp) v = d.kind === "timing" ? Math.min(d.unit === "s" ? 600 : 600000, Math.max(0, v)) : d.kind === "counter" ? Math.min(100, Math.max(1, v)) : Math.min(1e12, Math.max(-1e12, v));
  return { m: input.m, op: input.op, v, l: Object.fromEntries(Object.entries(labels).sort(([a], [b]) => a.localeCompare(b))) };
}
export function reportingHandle(report: (name: string, op: Sample["op"], value: number, labels?: Record<string, string>) => void): AnyMetrics {
  return new Proxy(Object.create(null), { get: (_, name) => typeof name !== "string" ? undefined : new Proxy(Object.create(null), { get: (_, op) => (value: number = op === "add" ? 1 : NaN, labels?: Record<string, string>) => report(name, op as Sample["op"], value, labels) }) });
}
