import { join } from "node:path";
import type { BackupConfig } from "./index";

export function destinationKey(config: BackupConfig) {
  return config.type === "fs" ? `fs:${config.directory}` : `r2:${config.account}/${config.bucket}`;
}

export async function backupState(home: string, config?: BackupConfig) {
  const state = await Bun.file(join(home, "backup-state.json")).json().catch(() => null);
  return config && state?.destination && state.destination !== destinationKey(config) ? null : state;
}
