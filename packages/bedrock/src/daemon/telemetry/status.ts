import type { Database } from "bun:sqlite";
import { customSummary } from "./custom-store";
import { unpackRed, unpackResource } from "./encoding";
import { emptyRed, mergeRed, percentiles, type Red } from "./model";

export function history(db: Database, pebble: string, from: number, to: number) {
  const losses = db.query<{ reason: string; count: number }, [string]>("SELECT reason,count FROM losses WHERE pebble=?").all(pebble);
  return {
    writer_coverage: db.query("SELECT start AS from_ms,end AS to_ms FROM windows WHERE end>=? AND start<=? ORDER BY id DESC LIMIT 128").all(from, to),
    retained_losses: Object.fromEntries(losses.map(row => [row.reason, row.count])),
  };
}

function latest(db: Database, kind: "resources" | "lifecycle", pebble: string, from: number, to: number) {
  // Match the newest id in the public query even when a late event has an older timestamp.
  return db.query<{ id: number; value: string }, [string, string, number, number]>(`SELECT id,value FROM records WHERE id=(
    SELECT max(id) FROM records WHERE kind=? AND pebble=? AND step=0 AND time BETWEEN ? AND ?)`).get(kind, pebble, from, to);
}

export function readStatus(db: Database, pebble: string, to: number, measurable: boolean) {
  const from = Math.ceil((to - 300000) / 1000) * 1000;
  const red = new Map<string, Red>();
  // Four classes can exceed one public page. Only the merged histograms need to cross the Worker boundary.
  const rows = db.query<{ time: number; traffic: string; value: string }, [string, number, number]>(
    "SELECT time,traffic,value FROM records INDEXED BY rollup WHERE kind='metrics' AND pebble=? AND step=1 AND step>0 AND time BETWEEN ? AND ? ORDER BY time");
  const coverage: { from_ms: number | null; to_ms: number | null } = { from_ms: null, to_ms: null };
  for (const row of rows.iterate(pebble, from, to)) {
    coverage.from_ms ??= row.time;
    coverage.to_ms = row.time;
    red.set(row.traffic, mergeRed(red.get(row.traffic) ?? emptyRed(), unpackRed(row.value)));
  }
  const last_5m = Object.fromEntries([...red].map(([traffic, value]) => [traffic, {
    ...value, starts_per_s: value.starts / 300, completions_per_s: value.completions / 300, p95: percentiles(value),
  }]));
  const resource = measurable && latest(db, "resources", pebble, to - 60000, to);
  const event = latest(db, "lifecycle", pebble, 0, to);
  return {
    last_5m, coverage, ...history(db, pebble, from, to),
    resources: resource ? unpackResource(resource.value) : null,
    lifecycle: event ? { id: event.id, ...JSON.parse(event.value) } : null,
    custom_metrics: customSummary(db, pebble),
  };
}
