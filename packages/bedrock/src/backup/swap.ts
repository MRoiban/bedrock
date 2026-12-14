import { resolve, join } from "node:path";
import { existsSync } from "node:fs";
import { lstat, rename, rm, writeFile } from "node:fs/promises";
import { BedrockError } from "../error";

const inspect = (path: string) => lstat(path).catch(error => {
  if (error.code !== "ENOENT") throw error;
  return undefined;
});

function interrupted(root: string) {
  return new BedrockError("RESTORE_INTERRUPTED", "An earlier restore needs attention.",
    `Inspect ${root}.restore-pending and preserve the directory it names. Resolve the interrupted swap before retrying.`);
}

export function checkStartup(root: string) {
  root = resolve(root);
  if (!existsSync(join(root, "db.sqlite")) && existsSync(root + ".restore-pending")) throw interrupted(root);
}

export async function checkDestination(root: string) {
  root = resolve(root);
  if (await inspect(root + ".restore-pending")) throw interrupted(root);
  const existing = await inspect(root);
  if (existing && !existing.isDirectory()) throw new BedrockError("INVALID_RESTORE_DESTINATION",
    "The restore destination is not a directory.", `Check ${root} and the configured data root.`);
  return !!existing;
}

export async function installSnapshot(stage: string, root: string) {
  root = resolve(root);
  if (!await checkDestination(root)) {
    await rename(stage, root);
    return null;
  }

  const marker = root + ".restore-pending";
  const previous = `${root}.before-restore-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  // Never replace another recovery attempt's only pointer to the old data.
  try { await writeFile(marker, previous, { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw interrupted(root);
    throw error;
  }
  let moved = false;
  try {
    await rename(root, previous);
    moved = true;
    await rename(stage, root);
  } catch (error) {
    if (moved) {
      try { await rename(previous, root); }
      catch (rollback) {
        throw new BedrockError("RESTORE_INTERRUPTED", `Restore failed (${error}) and rollback failed (${rollback}).`,
          `Recover ${previous} before restarting. The marker is ${marker}.`);
      }
    }
    await rm(marker, { force: true }).catch(reason => console.warn(`Could not clear ${marker} after rollback`, reason));
    throw error;
  }
  // The new data is already live on disk. A leftover marker still protects the next restore.
  await rm(marker, { force: true }).catch(error => console.warn(`Restored data but could not remove ${marker}`, error));
  return previous;
}
