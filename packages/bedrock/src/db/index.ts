import { pebbleTokens, migrateTokens } from "../runtime/token-schema";
import { idempotencyMigration } from "../runtime/idempotency";
import { files, storageMigration } from "../storage/schema";
import type { Database } from "bun:sqlite";
import { openReader, openWriter } from "./writer";
import { checkStartup } from "../backup/swap";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getTableName, is, Table } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { asBedrockError, BedrockError } from "../error";
import { writeEffects } from "./effects";
import { TableTracker } from "./tracker";
import { createCheckpoints } from "./checkpoints";

export { TableTracker } from "./tracker";
export type { TableUsage } from "./tracker";
export { migrationPlan, applyMigrations, readMigrations, replayMigrations, validateMigrationSql } from "./migrations";

export function defaultDataDir(name: string) {
  return join(process.env.BEDROCK_HOME ?? join(homedir(), ".bedrock"), "pebbles", name, "data");
}

export function openDatabase(dataDir: string, schema: Record<string, unknown> = {}, tokens = false) {
  let sqlite: Database | undefined;
  try {
    checkStartup(dataDir);
    mkdirSync(resolve(dataDir), { recursive: true });
    const path = join(dataDir, "db.sqlite");
    sqlite = openWriter(path);
    // NORMAL avoids fsync on most commits (WAL reuse can still sync): WAL still survives process crashes, and power loss can drop only the latest commits.
    sqlite.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    sqlite.exec(storageMigration);
    sqlite.exec(idempotencyMigration);
    if (tokens) migrateTokens(sqlite);
    schema = { ...schema, _bedrockFiles: files, ...(tokens ? { _bedrockTokens: pebbleTokens } : {}) };
    const tableNames = new Set(Object.values(schema).filter(t => is(t, Table)).map(t => getTableName(t as Table)));
    const tracker = new TableTracker(tableNames);
    const refreshTracking = () => tracker.setEffects(writeEffects(sqlite!));
    refreshTracking();
    const db = drizzle(sqlite, { schema, logger: tracker });
    const checkpoints = createCheckpoints(sqlite, join(resolve(dataDir), "db.sqlite"));
    // Finalize cached statements so Windows can move or remove the database after close.
    // The reader goes first: a read-only connection cannot run SQLite's last-close checkpoint.
    const closeWriter = () => { reader?.sqlite.close(true); reader = undefined; sqlite!.close(true); };
    let reader: { sqlite: Database; db: typeof db } | undefined;
    // Opened on first use, so migrations finish first and tools that never query pay nothing.
    const openedReader = () => {
      if (reader) return reader;
      const connection = openReader(path);
      return reader = { sqlite: connection, db: drizzle(connection, { schema, logger: tracker }) };
    };
    return { dataDir, sqlite, db, reader: openedReader, tracker, tableNames, refreshTracking, checkpoints,
      close() { checkpoints.stop(); closeWriter(); },
      closeAsync(deadline = Date.now() + 500) { return checkpoints.close(closeWriter, deadline); },
    };
  } catch (error) {
    sqlite?.close(true);
    throw asBedrockError(error, "DATABASE_OPEN_FAILED", "Check that the data directory is writable and the SQLite file is valid.", dataDir);
  }
}
