import { Database } from "bun:sqlite";
import { parentPort, workerData } from "node:worker_threads";

const db = new Database(workerData, { readonly: true });
try {
  const check = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get();
  const files = db.query("SELECT name FROM sqlite_schema WHERE type='table' AND name='_bedrock_files'").get();
  parentPort!.postMessage(check?.integrity_check !== "ok" ? null
    : files ? db.query("SELECT id, bucket, sha256 FROM _bedrock_files").all() : []);
} finally { db.close(); }
