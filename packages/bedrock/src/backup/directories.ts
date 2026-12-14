import { captureFile } from "./capture";
import { restoreObject } from "./objects";
import { lstat, readdir, mkdir, chmod, utimes } from "node:fs/promises";
import { join } from "node:path";
import type { DirectoryBackup } from "../config/hosting";
import { invalidDirectory, safeRelative, validateDirectories } from "./paths";
import type { BackupTarget } from "./target";

export interface DirectoryFile { path: string; sha256: string; size: number; mode: number; mtimeMs: number }
export interface DirectoryManifest { directories: Record<string, DirectoryFile[]>; emptyDirs: Record<string, string[]> }

async function saveFile(target: Pick<BackupTarget, "put" | "exists">, base: string, source: string, length: number, temp?: string) {
  // Avoid staging unchanged large files. The target verifies reused content on every snapshot.
  let checked: string | undefined;
  if (temp && length > 1024 * 1024) {
    const hash = new Bun.CryptoHasher("sha256");
    let size = 0;
    for await (const chunk of Bun.file(source).stream()) { hash.update(chunk); size += chunk.length; }
    checked = hash.digest("hex");
    if (await target.exists(`${base}files/${checked}`)) return { sha256: checked, size };
  }
  // The source may have changed since the first read. Only publish the staged hash.
  const { sha256, size, body } = await captureFile(source, temp);
  const key = `${base}files/${sha256}`;
  if (checked === sha256 || !await target.exists(key)) await target.put(key, body);
  return { sha256, size };
}

export async function snapshotDirectories(target: Pick<BackupTarget, "put" | "exists">, base: string, dataDir: string, config: DirectoryBackup, temp?: string): Promise<DirectoryManifest> {
  validateDirectories(config);
  const result: DirectoryManifest = { directories: Object.create(null), emptyDirs: Object.create(null) };
  const globs = (config.exclude ?? []).map(pattern => new Bun.Glob(pattern));
  for (const root of config.directories) {
    const files: DirectoryFile[] = result.directories[root] = [];
    const empty: string[] = result.emptyDirs[root] = [];
    async function walk(path: string) {
      const relative = path ? `${root}/${path}` : root;
      if (globs.some(glob => glob.match(relative) || glob.match(relative + "/"))) return;
      const stat = await lstat(join(dataDir, relative)).catch(error => { if (error.code === "ENOENT") return undefined; throw error; });
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory() && !stat.isFile()) return;
      if (path) safeRelative(path);
      if (stat.isDirectory()) {
        const entries = await readdir(join(dataDir, relative));
        if (!entries.length) empty.push(path);
        for (const name of entries.sort()) await walk(path ? `${path}/${name}` : name);
      } else if (stat.isFile()) {
        const { sha256, size } = await saveFile(target, base, join(dataDir, relative), stat.size, temp);
        files.push({ path, sha256, size, mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs });
      }
    }
    // Each parent is checked too: a symlink root ancestor must never escape dataDir.
    let parent = dataDir, safe = true;
    for (const part of root.split("/")) {
      parent = join(parent, part);
      const stat = await lstat(parent).catch(error => { if (error.code === "ENOENT") return undefined; throw error; });
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) { safe = false; break; }
    }
    if (safe) await walk("");
  }
  return result;
}
export async function restoreDirectories(target: BackupTarget, base: string, stage: string, manifest: Partial<DirectoryManifest>) {
  const directories = manifest.directories ?? {};
  validateDirectories({ directories: Object.keys(directories) });
  for (const [root, files] of Object.entries(directories)) {
    await mkdir(join(stage, root), { recursive: true });
    for (const path of manifest.emptyDirs?.[root] ?? []) {
      if (path) safeRelative(path);
      await mkdir(join(stage, root, path), { recursive: true });
    }
    for (const file of files) {
      safeRelative(file.path);
      if (!/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0 || !Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777 || !Number.isFinite(file.mtimeMs)) throw invalidDirectory();
      const destination = join(stage, root, file.path);
      await mkdir(join(destination, ".."), { recursive: true });
      await restoreObject(target, `${base}files/${file.sha256}`, destination, file.sha256, false, file.size);
      await chmod(destination, file.mode);
      await utimes(destination, file.mtimeMs / 1000, file.mtimeMs / 1000);
    }
  }
}
