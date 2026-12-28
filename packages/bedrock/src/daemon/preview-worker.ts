import { Database } from "bun:sqlite";
import { copyFile, link, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

declare const self: Worker;

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function copy(from: string, to: string) {
  const path = join(to, "db.sqlite");
  const source = new Database(join(from, "db.sqlite"), { readonly: true });
  try { source.exec("PRAGMA busy_timeout=5000"); source.query("VACUUM INTO ?").run(path); }
  finally { source.close(); }
  const database = new Database(path, { readonly: true });
  let files: { bucket: string; id: string }[] = [];
  try {
    if (database.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_bedrock_files'").get())
      files = database.query("SELECT bucket, id FROM _bedrock_files").all() as typeof files;
  } finally { database.close(); }
  for (const { bucket, id } of files) {
    const target = join(to, "files", bucket, id), original = join(from, "files", bucket, id);
    await mkdir(dirname(target), { recursive: true });
    // Storage never edits a stored file in place, so both pebbles can share its bytes.
    try { await link(original, target); }
    catch (error) {
      // Deleted in production since the snapshot.
      if (missing(error)) continue;
      await copyFile(original, target).catch(error => { if (!missing(error)) throw error; });
    }
  }
}

self.onmessage = async ({ data }: MessageEvent<{ from: string; to: string }>) => {
  try { await copy(data.from, data.to); self.postMessage("done"); }
  catch (error) { self.postMessage({ error: error instanceof Error ? error.message : String(error) }); }
};
