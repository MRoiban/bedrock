import { BedrockError } from "../../error";
import type { Telemetry } from "./index";
import type { Query } from "./model";
export function duration(value: string, parameter = "duration") {
  const match = /^(\d+)(s|m|h|d)$/.exec(value);
  const result = match ? Number(match[1]) * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2]!] ?? 0) : 0;
  if (!result || !Number.isSafeInteger(result) || result > 365 * 86400000) throw new BedrockError("INVALID_ARGS", `Invalid ${parameter} '${value}'.`, "Use a positive duration up to 365d, for example 15m or 1h.");
  return result;
}
export function telemetryQuery(url: URL, kind: Query["kind"], pebble: string): Query {
  const to = Number(url.searchParams.get("to") ?? Date.now());
  const from = Number(url.searchParams.get("from") ?? to - duration(url.searchParams.get("since") ?? (kind === "logs" ? "7d" : "1h"), "since"));
  const steps: { [key: string]: number } = { "1m": 60, "1h": 3600, "1d": 86400 };
  const step = steps[url.searchParams.get("step") ?? "1m"];
  const limit = Number(url.searchParams.get("limit") ?? 1000);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new BedrockError("INVALID_ARGS", `Invalid limit '${url.searchParams.get("limit")}'.`, "Use limit 1–1000.");
  if (!step) throw new BedrockError("INVALID_ARGS", `Invalid step '${url.searchParams.get("step")}'.`, "Use step 1m|1h|1d.");
  const token = url.searchParams.get("cursor");
  const decoded = token ? Buffer.from(token, "base64url").toString("utf8") : null;
  if (token && (!/^v1:[1-9]\d*$/.test(decoded ?? "") || Buffer.from(decoded!).toString("base64url") !== token)) throw new BedrockError("INVALID_ARGS", "Invalid telemetry cursor.", "Use the opaque cursor returned by the previous page.");
  const cursor = decoded ? decoded.slice(3) : null;
  if (![from, to].every(Number.isSafeInteger) || from < 0 || from > to || to - from > 365 * 86400000 || !step || !Number.isInteger(limit) || limit < 1 || limit > 1000 || cursor !== null && (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))))
    throw new BedrockError("INVALID_ARGS", "Invalid telemetry range or pagination.", "Use from/to epoch milliseconds, step 1m|1h|1d, limit 1–1000 and the returned cursor.");
  const search = url.searchParams.get("q");
  if (search && (kind !== "logs" || search.length > 1024)) throw new BedrockError("INVALID_ARGS", "Invalid log query.", "Use an FTS5 query of at most 1024 characters.");
  return { kind, pebble, from, to, step, limit, ...(cursor !== null ? { cursor: Number(cursor) } : {}), ...(search ? { search } : {}) };
}
export async function collectStatus(store: Telemetry | undefined, records: { name: string }[], measurable: ReadonlySet<string>) {
  const read = records.length ? store?.statusReader() : undefined;
  const unknown = { resident: null, swap: null, cpu_us: null, oom_kills: null, source: null };
  const empty = { count: 0, last_seen: null };
  async function observe(pebble: string) {
    if (!store || !read) return { custom_metrics: empty, telemetry: null };
    try {
      const { custom_metrics, ...summary } = await read(pebble, measurable.has(pebble));
      return { custom_metrics, telemetry: {
        ...summary, resources: summary.resources ?? unknown, now: store.now(pebble), cursor: null,
        drops: store.drops(pebble), drop_scope: "daemon_boot", collected_since: store.started,
      } };
    } catch {
      return { custom_metrics: empty, telemetry: {
        now: store.now(pebble), last_5m: null, resources: unknown, lifecycle: null,
        coverage: { from_ms: null, to_ms: null }, cursor: null, drops: store.drops(pebble), unavailable: true,
      } };
    }
  }
  // The Worker limits pending RPCs. Read sequentially so a large installation cannot exhaust the queue.
  const observations = new Map<string, Awaited<ReturnType<typeof observe>>>();
  for (const { name } of records) observations.set(name, await observe(name));
  return observations;
}
