import { Database } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BedrockError, asBedrockError } from "../error";

// A separate file lets SQLite release the cross-process lock on crash without blocking identity writes.
export async function lockDataRoot(home: string) {
  await mkdir(home, { recursive: true });
  const lock = new Database(join(home, "data-lock.sqlite"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
    return () => lock.close();
  } catch (error) {
    lock.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY") {
      throw new BedrockError("DAEMON_RUNNING", "Another daemon or data move owns this home.", "Stop the daemon or wait for the data move to finish.");
    }
    throw asBedrockError(error, "DATA_LOCK_FAILED", "Check the home directory and retry.");
  }
}
