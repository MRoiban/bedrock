import type { Database } from "bun:sqlite";

// SQLite can seek each endpoint separately. Skip the second scan for an empty range.
export function timeBounds(db: Database, table: "records" | "records INDEXED BY rollup", filter: string, params: (string | number)[]) {
  return db.query(`SELECT from_ms, CASE WHEN from_ms IS NOT NULL THEN
    (SELECT max(time) FROM ${table} WHERE ${filter}) END AS to_ms
    FROM (SELECT min(time) AS from_ms FROM ${table} WHERE ${filter})`).get(...params, ...params);
}
