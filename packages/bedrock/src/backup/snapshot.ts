import { restoreObject } from "./objects";
import { restoreDirectories, type DirectoryManifest } from "./directories";
import type { DirectoryBackup } from "../config/hosting";
import { Worker } from "node:worker_threads";
import { mkdir, rm, rename } from "node:fs/promises";
import { join } from "node:path";
import { BedrockError } from "../error";
import type { BackupTarget } from "./target";
import { snapshotInWorker } from "./snapshot-thread";

export interface Manifest extends Partial<DirectoryManifest> {
  timestamp: string;
  db: string;
  dbSha256: string;
  files: Record<string, string>;
  version: string;
  migrations: { name: string; hash: string }[];
}
export const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const prefix = (name: string) => name === "_daemon" ? "daemon/" : `pebbles/${name}/`;
interface FileRow { id: string; bucket: string; sha256: string }

async function inspectDatabase(path: string) {
  const worker = new Worker(new URL("./restore-worker.ts", import.meta.url), { workerData: path });
  try {
    return await new Promise<FileRow[]>((resolve, reject) => {
      const fail = () => reject(new BedrockError("BACKUP_CORRUPT", "SQLite backup could not be verified.", "Inspect the snapshot and retry with a verified database."));
      worker.once("error", fail);
      worker.once("exit", fail);
      worker.once("message", (rows: FileRow[] | null) => rows ? resolve(rows) : fail());
    });
  } finally { await worker.terminate(); }
}

export async function snapshot(target: BackupTarget, name: string, databasePath: string, filesDir?: string, now = new Date(), directories?: DirectoryBackup): Promise<Manifest> {
  return snapshotInWorker(target, { name, databasePath, filesDir, now, directories });
}

export async function manifests(target: BackupTarget, name: string, strict = false) {
  const entries: { key: string; manifest: Manifest }[] = [];
  for (const key of await target.list(`${prefix(name)}manifests/`)) {
    if (!key.endsWith(".json")) continue;
    try {
      const manifest: Manifest = JSON.parse(new TextDecoder().decode(await target.get(key)));
      if (!Number.isFinite(Date.parse(manifest.timestamp)) || !manifest.db.startsWith(`${prefix(name)}db/`) ||
          !/^[a-f0-9]{64}$/.test(manifest.dbSha256) || !manifest.files || typeof manifest.files !== "object" ||
          Object.values(manifest.directories ?? {}).some(files => !Array.isArray(files))) throw new Error();
      const hashes = [...Object.values(manifest.files), ...Object.values(manifest.directories ?? {}).flat().map(file => file.sha256)];
      if (manifest.db.slice(prefix(name).length + 3).includes("/") || hashes.some(value => !/^[a-f0-9]{64}$/.test(value))) throw new Error();
      entries.push({ key, manifest });
    } catch {
      const error = new BedrockError("BACKUP_CORRUPT", `Cannot read manifest ${key}.`, "Repair or quarantine that manifest before pruning.");
      if (strict) throw error;
      console.warn(error.message);
    }
  }
  return entries;
}

export async function selectManifest(target: BackupTarget, name: string, at?: string) {
  const entries = await manifests(target, name, !at);
  const manifest = entries.map(entry => entry.manifest).filter(entry => !at || entry.timestamp === at).sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
  if (!manifest) throw new BedrockError("BACKUP_NOT_FOUND", "No matching backup exists.", "Use bedrock backup ls <pebble> and pass an exact timestamp with --at.");
  return manifest;
}

export const DEFAULT_KEEP = 24;
export async function prune(target: BackupTarget, name: string, keep = DEFAULT_KEEP) {
  const entries = (await manifests(target, name, true)).sort((a, b) => b.manifest.timestamp.localeCompare(a.manifest.timestamp));
  const retained = entries.slice(0, keep);
  for (const entry of entries.slice(keep)) { await target.delete(entry.key); await target.delete(entry.manifest.db); }
  const blobs = new Set(retained.flatMap(entry => [...Object.values(entry.manifest.files), ...Object.values(entry.manifest.directories ?? {}).flat().map(file => file.sha256)]));
  for (const key of await target.list(`${prefix(name)}files/`)) if (!blobs.has(key.split("/").at(-1)!)) await target.delete(key);
  // Failed uploads can leave database objects without manifests.
  const databases = new Set(retained.map(entry => entry.manifest.db));
  for (const key of await target.list(`${prefix(name)}db/`)) if (!databases.has(key)) await target.delete(key);
}

export async function restoreData(target: BackupTarget, name: string, dataDir: string, at?: string) {
  const manifest = await selectManifest(target, name, at);
  const stage = `${dataDir}.restore-${crypto.randomUUID()}`;
  const previous = `${dataDir}.before-restore-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  try {
    await mkdir(stage, { recursive: true });
    await restoreObject(target, manifest.db, join(stage, "db.sqlite"), manifest.dbSha256, true);
    const rows = await inspectDatabase(join(stage, "db.sqlite"));
    if (rows.length !== Object.keys(manifest.files).length) throw new BedrockError("BACKUP_CORRUPT", "Manifest file count differs from database.", "Choose another snapshot.");
    for (const row of rows) {
      if (!/^[a-z0-9_-]{1,32}$/.test(row.bucket) || !/^[\w-]+$/.test(row.id) || !/^[a-f0-9]{64}$/.test(row.sha256) || manifest.files[row.id] !== row.sha256) throw new BedrockError("BACKUP_CORRUPT", "Manifest file metadata differs from database.", "Choose another snapshot.");
      await mkdir(join(stage, "files", row.bucket), { recursive: true });
      await restoreObject(target, `${prefix(name)}files/${row.sha256}`, join(stage, "files", row.bucket, row.id), row.sha256);
    }
    await restoreDirectories(target, prefix(name), stage, manifest);
    const marker = `${dataDir}.restore-pending`;
    await Bun.write(marker, previous);
    await rename(dataDir, previous);
    try { await rename(stage, dataDir); }
    catch (error) { await rename(previous, dataDir); throw error; }
    await rm(marker, { force: true });
    return { timestamp: manifest.timestamp, previous };
  } finally { await rm(stage, { recursive: true, force: true }); }
}
