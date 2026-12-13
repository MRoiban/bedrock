import type { DirectoryBackup } from "../config/hosting";
import { BedrockError } from "../error";

export const invalidDirectory = () => new BedrockError("INVALID_BACKUP_DIRECTORY", "Unsafe or reserved backup directory path.", "Use relative paths outside db.sqlite, files and uploads. Omit dot segments, colons and backslashes.");
export function safeRelative(path: string, root = false) {
  if (typeof path !== "string" || !path || path.includes("\\") || path.includes(":") || path.includes("\0") || path.split("/").some(part => !part || part === "." || part === "..")) throw invalidDirectory();
  if (root && /^(?:db\.sqlite(?:-wal|-shm)?|files|uploads)$/i.test(path.split("/")[0]!)) throw invalidDirectory();
  return path;
}
export function validateDirectories(config?: DirectoryBackup) {
  if (!config) return;
  if (!Array.isArray(config.directories) || config.exclude && (!Array.isArray(config.exclude) || config.exclude.some(pattern => typeof pattern !== "string"))) throw invalidDirectory();
  const roots: string[] = [];
  for (const dir of config.directories) {
    safeRelative(dir, true);
    if (roots.some(root => root === dir || root.startsWith(dir + "/") || dir.startsWith(root + "/"))) throw invalidDirectory();
    roots.push(dir);
  }
}
