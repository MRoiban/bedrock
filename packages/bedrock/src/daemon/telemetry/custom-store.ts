import { findRollup, updateRollup } from "./rollup";
import type { Database } from "bun:sqlite";
import { mergeMetric } from "../../metrics/aggregate";
import { normalized, type MetricMap } from "../../metrics/declarations";
import { metricVersion, type CustomRecord } from "./custom";
import { quantile, type Query } from "./model";
export function setupCustom(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS custom_definitions(pebble TEXT NOT NULL,metric TEXT NOT NULL,version TEXT NOT NULL,value TEXT NOT NULL,first_seen INTEGER NOT NULL,last_seen INTEGER NOT NULL,bytes INTEGER NOT NULL,PRIMARY KEY(pebble,metric,version));
    CREATE TRIGGER IF NOT EXISTS custom_definition_insert AFTER INSERT ON custom_definitions BEGIN INSERT INTO accounting(kind,bytes) VALUES('custom',new.bytes) ON CONFLICT(kind) DO UPDATE SET bytes=bytes+new.bytes; END;
    CREATE TRIGGER IF NOT EXISTS custom_definition_delete AFTER DELETE ON custom_definitions BEGIN UPDATE accounting SET bytes=bytes-old.bytes WHERE kind='custom'; END;
    CREATE TRIGGER IF NOT EXISTS custom_definition_update AFTER UPDATE OF bytes ON custom_definitions BEGIN UPDATE accounting SET bytes=bytes+new.bytes-old.bytes WHERE kind='custom'; END;
    CREATE TABLE IF NOT EXISTS custom_accounts(pebble TEXT PRIMARY KEY,bytes INTEGER NOT NULL);
    INSERT OR IGNORE INTO custom_accounts SELECT pebble,sum(bytes) FROM (SELECT pebble,bytes FROM records WHERE kind='custom' UNION ALL SELECT pebble,bytes FROM custom_definitions) GROUP BY pebble;
    CREATE TRIGGER IF NOT EXISTS custom_account_insert AFTER INSERT ON records WHEN new.kind='custom' BEGIN INSERT INTO custom_accounts VALUES(new.pebble,new.bytes) ON CONFLICT(pebble) DO UPDATE SET bytes=bytes+new.bytes; END;
    CREATE TRIGGER IF NOT EXISTS custom_account_delete AFTER DELETE ON records WHEN old.kind='custom' BEGIN UPDATE custom_accounts SET bytes=bytes-old.bytes WHERE pebble=old.pebble; END;
    CREATE TRIGGER IF NOT EXISTS custom_account_update AFTER UPDATE OF bytes ON records WHEN old.kind='custom' BEGIN UPDATE custom_accounts SET bytes=bytes+new.bytes-old.bytes WHERE pebble=old.pebble; END;
    CREATE TRIGGER IF NOT EXISTS custom_local_definition_insert AFTER INSERT ON custom_definitions BEGIN INSERT INTO custom_accounts VALUES(new.pebble,new.bytes) ON CONFLICT(pebble) DO UPDATE SET bytes=bytes+new.bytes; END;
    CREATE TRIGGER IF NOT EXISTS custom_local_definition_delete AFTER DELETE ON custom_definitions BEGIN UPDATE custom_accounts SET bytes=bytes-old.bytes WHERE pebble=old.pebble; END;
    CREATE TRIGGER IF NOT EXISTS custom_local_definition_update AFTER UPDATE OF bytes ON custom_definitions BEGIN UPDATE custom_accounts SET bytes=bytes+new.bytes-old.bytes WHERE pebble=old.pebble; END;
    CREATE INDEX IF NOT EXISTS custom_pebble_budget ON records(pebble,time,id) WHERE kind='custom';`);
}
export function declareCustom(db: Database, pebble: string, definitions: MetricMap, now = Date.now(), room: (bytes: number, keep?: number) => boolean = () => true) {
  for (const [name, d] of Object.entries(definitions)) {
    const version = metricVersion(d), value = JSON.stringify(normalized(name, d)), bytes = Buffer.byteLength(value) + 192;
    const old = db.query<{ bytes: number }, [string, string, string]>("SELECT bytes FROM custom_definitions WHERE pebble=? AND metric=? AND version=?").get(pebble, name, version);
    if (!room(bytes - (old?.bytes ?? 0))) continue;
    db.query(`INSERT INTO custom_definitions VALUES(?,?,?,?,?,?,?) ON CONFLICT(pebble,metric,version) DO UPDATE SET value=excluded.value,last_seen=excluded.last_seen,bytes=excluded.bytes`)
      .run(pebble, name, version, value, now, now, bytes);
  }
}
export function writeCustom(db: Database, record: CustomRecord, room: (bytes: number, keep?: number) => boolean, now: number) {
  declareCustom(db, record.pebble, { [record.definition.name]: record.definition }, now, room);
  if (!db.query("SELECT 1 FROM custom_definitions WHERE pebble=? AND metric=? AND version=?").get(record.pebble, record.definition.name, record.version)) return 1;
  const traffic = JSON.stringify([record.definition.name, record.version, record.labels]);
  let dropped = 0;
  for (const step of [60, 3600, 86400]) {
    if (record.time < now - ({ 60: 7, 3600: 90, 86400: 365 }[step]! * 86400000)) continue;
    const time = Math.floor(record.time / (step * 1000)) * step * 1000;
    const old = findRollup(db, "custom", record.pebble, time, step, traffic);
    const value = JSON.stringify(old ? mergeMetric(JSON.parse(old.value), record.value) : record.value), bytes = Buffer.byteLength(value) + Buffer.byteLength(traffic) + 128;
    if (!room(bytes - (old?.bytes ?? 0), old?.id)) { dropped++; continue; }
    if (old) updateRollup(db, old, value, bytes);
    else db.query("INSERT INTO records(kind,pebble,time,step,traffic,value,bytes) VALUES('custom',?,?,?,?,?,?)").run(record.pebble, time, step, traffic, value, bytes);
  }
  return dropped;
}
export function customSummary(db: Database, pebble: string) {
  return db.query<{ count: number; last_seen: number | null }, [string]>(
    "SELECT count(DISTINCT metric) AS count,max(last_seen) AS last_seen FROM custom_definitions WHERE pebble=?").get(pebble)!;
}

export function customDefinitions(db: Database, pebble: string, current?: MetricMap) {
  return db.query<{ metric: string; version: string; value: string; first_seen: number; last_seen: number }, [string]>("SELECT metric,version,value,first_seen,last_seen FROM custom_definitions WHERE pebble=? ORDER BY metric,first_seen").all(pebble).map(row => {
    const active = !!current && Object.hasOwn(current, row.metric) && metricVersion(current[row.metric]!) === row.version;
    return { ...JSON.parse(row.value), ...(active ? normalized(row.metric, current![row.metric]!) : {}), version: row.version, first_seen: row.first_seen, last_seen: row.last_seen, current: active };
  });
}
export function queryCustom(db: Database, query: Query, definitions: ReturnType<typeof customDefinitions>) {
  const params: (string | number)[] = [query.pebble, query.from, query.to, query.step];
  let filter = "kind='custom' AND pebble=? AND time>=? AND time<=? AND step=? AND step>0";
  if (query.metric) { filter += " AND json_extract(traffic,'$[0]')=?"; params.push(query.metric); }
  const coverage = db.query(`SELECT min(time) AS from_ms,max(time) AS to_ms FROM records INDEXED BY rollup WHERE ${filter}`).get(...params);
  if (query.cursor !== undefined) { filter += " AND id<?"; params.push(query.cursor); }
  const page = db.query<{ id: number; time: number; traffic: string; value: string }, (string | number)[]>(`SELECT id,time,traffic,value FROM records INDEXED BY rollup WHERE ${filter} ORDER BY id DESC LIMIT ?`).all(...params, query.limit + 1);
  const rows = page.slice(0, query.limit).map(row => {
    const [metric, version, labels] = JSON.parse(row.traffic), value = JSON.parse(row.value);
    return { time: row.time, step: query.step, metric, version, labels, value, ...(value.hist ? { p50: quantile(value.hist, .5), p95: quantile(value.hist, .95) } : {}) };
  });
  return { definitions: definitions.filter(d => !query.metric || d.name === query.metric), rows, cursor: page.length > query.limit ? Buffer.from(`v1:${page[query.limit - 1]!.id}`).toString("base64url") : null, range: { from_ms: query.from, to_ms: query.to }, coverage, resolution_s: query.step,
    retained_losses: Object.fromEntries(db.query<{ reason: string; count: number }, [string]>("SELECT reason,count FROM losses WHERE pebble=?").all(query.pebble).map(row => [row.reason, row.count])) };
}
