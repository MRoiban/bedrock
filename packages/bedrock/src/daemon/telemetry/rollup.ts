import type { Database } from "bun:sqlite";

interface Rollup { id: number; value: string; bytes: number }

export function findRollup(db: Database, kind: "metrics" | "resources" | "custom", pebble: string, time: number, step: number, traffic = "") {
  // Include the partial index predicate and every key. A retention scan grows with all pebbles' history.
  return db.query<Rollup, [string, string, number, number, string]>(
    "SELECT id,value,bytes FROM records INDEXED BY rollup WHERE kind=? AND pebble=? AND time=? AND step>0 AND step=? AND traffic=?"
  ).get(kind, pebble, time, step, traffic);
}

export function updateRollup(db: Database, row: Rollup, value: string, bytes: number) {
  // UPDATE OF bytes also runs three accounting triggers, even when the size is unchanged.
  if (bytes === row.bytes) db.query("UPDATE records SET value=? WHERE id=?").run(value, row.id);
  else db.query("UPDATE records SET value=?,bytes=? WHERE id=?").run(value, bytes, row.id);
}
