import { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { BedrockError, asBedrockError } from "../error";
import { sqlTokens } from "./tracker";

export interface Migration { name: string; sql: string; hash: string }

/** Every migration file in runner order: `*.sql` sorted by name. `meta/` and other files are ignored. */
export async function readMigrations(dir: string): Promise<Migration[]> {
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter(name => name.endsWith(".sql") && !name.startsWith(".")).sort();
  return Promise.all(names.map(async name => {
    const sql = await Bun.file(join(dir, name)).text();
    return { name, sql, hash: new Bun.CryptoHasher("sha256").update(sql).digest("hex") };
  }));
}

export async function migrationPlan(sqlite: Database, dir: string): Promise<Migration[]> {
  const exists = sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name='_bedrock_migrations'").get();
  const applied = new Map(exists
    ? (sqlite.query("SELECT name, hash FROM _bedrock_migrations").all() as { name: string; hash: string }[]).map(row => [row.name, row.hash])
    : []);
  const pending: Migration[] = [];
  for (const migration of await readMigrations(dir)) {
    if (!applied.has(migration.name)) pending.push(migration);
    else if (applied.get(migration.name) !== migration.hash) {
      throw new BedrockError("MIGRATION_CHANGED", `Applied migration ${migration.name} has changed.`, "Restore the applied file and put new changes in a new migration.");
    }
  }
  const last = [...applied.keys()].sort().at(-1);
  if (last && pending.some(m => m.name < last)) {
    // Independent merged branches can commute. Check the clean path and make the order difference explicit.
    const { scratch } = await replayMigrations(dir);
    scratch.close();
    console.warn(`MIGRATION_ORDER: new SQL sorts before applied migration ${last}. Verify that the merged changes also commute on populated data.`);
  }
  return pending;
}

export function validateMigrationSql(sql: string, name: string) {
  // The runner owns transaction boundaries, including when SQL comes from a generator.
  const tokens = sqlTokens(sql).map(t => t.toLowerCase());
  let trigger = false;
  let caseDepth = 0;
  let first = true;
  let transactionControl = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (first && token === "create") {
      trigger = tokens[i + 1] === "trigger" ||
        (["temp", "temporary"].includes(tokens[i + 1] ?? "") && tokens[i + 2] === "trigger");
    }
    if (first && !trigger && ["begin", "commit", "rollback", "savepoint", "release", "end"].includes(token)) transactionControl = true;
    if (trigger && token === "case") caseDepth++;
    if (trigger && token === "end") {
      if (caseDepth > 0) caseDepth--;
      else if (tokens[i + 1] === ";") trigger = false;
    }
    first = token === ";";
  }
  if (transactionControl) {
    throw new BedrockError("INVALID_MIGRATION", `Migration ${name} contains transaction control.`, "Remove transaction statements; Bedrock applies the pending batch atomically.");
  }
}

function disablesForeignKeys(sql: string) {
  const tokens = sqlTokens(sql, true).map(t => t.toLowerCase());
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== "pragma" || (i && tokens[i - 1] !== ";")) continue;
    const key = i + (tokens[i + 2] === "." ? 3 : 1);
    if (tokens[key]?.replaceAll("'", "") !== "foreign_keys") continue;
    const value = tokens[key + 1]?.replaceAll("'", "");
    if (value && ["off", "false", "no", "0"].includes(value)) return true;
    if (value && !["on", "true", "yes", "1", ";"].includes(value)) {
      throw new BedrockError("INVALID_MIGRATION", "Ambiguous foreign_keys pragma.", "Use PRAGMA foreign_keys=OFF or ON.");
    }
  }
  return false;
}

// Old code keeps serving until health succeeds. Protect its table and column names even if startup later fails.
function columns(sqlite: Database) {
  return new Set(sqlite.query<{ tbl: string; col: string }, []>(
    "SELECT m.name AS tbl, p.name AS col FROM sqlite_schema m JOIN pragma_table_xinfo(m.name) p WHERE m.type='table'"
  ).all().map(row => JSON.stringify([row.tbl, row.col])));
}

/**
 * Runs one migration atomically. `PRAGMA foreign_keys` is a no-op inside a transaction, so a
 * migration that asks for it off (a table rebuild) runs with foreign keys off around the
 * transaction and must pass `PRAGMA foreign_key_check` before it commits.
 */
export function runMigration(sqlite: Database, migration: Migration, record: () => boolean = () => true) {
  return runBatch(sqlite, [migration], record, false).length > 0;
}

function runBatch(sqlite: Database, plan: Migration[], record: (migration: Migration) => boolean, live: boolean) {
  for (const migration of plan) validateMigrationSql(migration.sql, migration.name);
  const pause = plan.some(m => disablesForeignKeys(m.sql)) &&
    (sqlite.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys === 1;
  if (pause) sqlite.exec("PRAGMA foreign_keys=OFF");
  try {
    return sqlite.transaction(() => {
      const before = live ? columns(sqlite) : undefined;
      const applied: string[] = [];
      for (const migration of plan) {
        try {
          if (!record(migration)) continue;
          sqlite.exec(migration.sql);
          if (pause && sqlite.query("PRAGMA foreign_key_check").get()) {
            throw new BedrockError("MIGRATION_FOREIGN_KEY", `Migration ${migration.name} leaves foreign key violations.`, "Repair the data and retry the batch.");
          }
          applied.push(migration.name);
        } catch (error) {
          throw asBedrockError(error, "MIGRATION_FAILED", `Fix ${migration.name} and retry. The pending batch was rolled back.`, sqlite.filename);
        }
      }
      if (before) {
        const after = columns(sqlite);
        for (const key of before) if (!after.has(key)) {
          throw new BedrockError("MIGRATION_INCOMPATIBLE", `Live migration would remove ${key}.`, "Use an additive migration or stop the pebble before deploying this change.");
        }
      }
      return applied;
    }).immediate();
  } finally { if (pause) sqlite.exec("PRAGMA foreign_keys=ON"); }
}

export async function applyMigrations(sqlite: Database, dir: string, live = false): Promise<string[]> {
  try {
    const plan = await migrationPlan(sqlite, dir);
    sqlite.exec("CREATE TABLE IF NOT EXISTS _bedrock_migrations (name TEXT PRIMARY KEY, hash TEXT NOT NULL, applied_at INTEGER NOT NULL)");
    if (!plan.length) return [];
    return runBatch(sqlite, plan, migration => {
      const row = sqlite.query("SELECT hash FROM _bedrock_migrations WHERE name=?").get(migration.name) as { hash: string } | null;
      if (row && row.hash !== migration.hash) throw new BedrockError("MIGRATION_CHANGED", `Migration ${migration.name} changed.`, "Restore the original migration.");
      if (row) return false;
      sqlite.query("INSERT INTO _bedrock_migrations (name, hash, applied_at) VALUES (?, ?, ?)").run(migration.name, migration.hash, Date.now());
      return true;
    }, live);
  } catch (error) {
    throw asBedrockError(error, "MIGRATION_FAILED", "Check the migrations directory and SQL files, then retry.", sqlite.filename);
  }
}

/**
 * Replays every migration into a fresh in-memory database exactly as the runner would. The
 * result is the schema the migrations produce, which is what `db generate` diffs against.
 */
export async function replayMigrations(dir: string, extra: Migration[] = []): Promise<{ scratch: Database; migrations: Migration[] }> {
  const scratch = new Database(":memory:", { strict: true });
  scratch.exec("PRAGMA foreign_keys=ON");
  const migrations = [...await readMigrations(dir), ...extra].sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
  let file = migrations[0]?.name ?? "migrations";
  try {
    runBatch(scratch, migrations, migration => { file = migration.name; return true; }, false);
  } catch (error) {
    scratch.close();
    const message = error instanceof Error ? error.message : String(error);
    throw new BedrockError("MIGRATION_REPLAY_FAILED", `Replaying migrations failed in ${file}: ${message}`,
      `Fix migrations/${file}. If two branches made the same change, remove the duplicate from the unapplied file and run bedrock db check.`);
  }
  return { scratch, migrations };
}
