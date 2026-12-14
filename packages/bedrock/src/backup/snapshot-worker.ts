import { parentPort, workerData } from "node:worker_threads";
import { Database } from "bun:sqlite";
import { createReadStream, createWriteStream } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { join, dirname } from "node:path";
import { asBedrockError, BedrockError } from "../error";
import { snapshotDirectories } from "./directories";
import { captureFile } from "./capture";
import type { Manifest } from "./snapshot";
import { fsTarget, r2Target, type BackupTarget } from "./target";
import { verifiedBlob } from "./objects";
import type { WorkerTarget } from "./snapshot-protocol";
import { fromSnapshotError, snapshotError, type SnapshotInput, type TargetRequest, type TargetReply } from "./snapshot-protocol";
import { version } from "../../package.json";

const port = parentPort!;
let nextId = 0;
const pending = new Map<number, { resolve: (value: boolean | void) => void; reject: (error: unknown) => void }>();
port.on("message", (reply: TargetReply) => {
  const request = pending.get(reply.id);
  pending.delete(reply.id);
  if ("error" in reply) request?.reject(fromSnapshotError(reply.error));
  else request?.resolve(reply.value);
});
function request(message: TargetRequest): Promise<boolean | void> {
  return new Promise((resolve, reject) => {
    pending.set(message.id, { resolve, reject });
    const transfer = message.method === "put" && message.body instanceof Uint8Array ? [message.body.buffer as ArrayBuffer] : [];
    port.postMessage(message, transfer);
  });
}
// Injected targets can contain functions and stay on the parent. Configured targets do all I/O here.
function snapshotTarget(destination?: WorkerTarget): Pick<BackupTarget, "put" | "exists"> {
  if (destination) {
    const remote = destination.type === "fs" ? fsTarget(destination.directory) : r2Target(destination);
    const verified = new Set<string>();
    return {
      async exists(key) {
        if (verified.has(key)) return true;
        if (!await verifiedBlob(remote, key)) return false;
        verified.add(key);
        return true;
      },
      async put(key, body) { await remote.put(key, body); verified.add(key); },
    };
  }
  return {
    exists: async key => !!await request({ id: nextId++, method: "exists", key }),
    put: async (key, body) => { await request({ id: nextId++, method: "put", key, body: body instanceof Uint8Array ? body : { path: body.name! } }); },
  };
}
const hasTable = (db: Database, name: string) => !!db.query("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);

async function snapshot(input: SnapshotInput & { temp: string; destination?: WorkerTarget }): Promise<Manifest> {
  const { name, databasePath, filesDir, now, directories, temp } = input;
  const target = snapshotTarget(input.destination);
  const path = join(temp, "snapshot.sqlite");
  const gzipPath = join(temp, "snapshot.sqlite.gz");
  let source: Database | undefined;
  let copy: Database | undefined;
  try {
    source = new Database(databasePath, { readonly: true });
    source.exec("PRAGMA busy_timeout=5000");
    source.query("VACUUM INTO ?").run(path);
    source.close(); source = undefined;
    copy = new Database(path, { readonly: true });
    const hasher = new Bun.CryptoHasher("sha256");
    await pipeline(createReadStream(path, { highWaterMark: 256 * 1024 }), new Transform({
      transform(chunk, _encoding, callback) { hasher.update(chunk); callback(null, chunk); },
    }), createGzip({ chunkSize: 256 * 1024 }), createWriteStream(gzipPath));
    const timestamp = now.toISOString();
    const filename = timestamp.replaceAll(":", "-");
    const base = name === "_daemon" ? "daemon/" : `pebbles/${name}/`;
    const manifest: Manifest = { timestamp, db: `${base}db/${filename}.sqlite.gz`, dbSha256: hasher.digest("hex"), files: {}, version, migrations: hasTable(copy, "_bedrock_migrations") ? copy.query("SELECT name, hash FROM _bedrock_migrations ORDER BY name").all() as Manifest["migrations"] : [] };
    if (filesDir && hasTable(copy, "_bedrock_files")) {
      const files = copy.query("SELECT id, bucket, sha256 FROM _bedrock_files").all() as { id: string; bucket: string; sha256: string }[];
      for (const file of files) {
        const key = `${base}files/${file.sha256}`;
        if (!await target.exists(key)) {
          const { body, sha256 } = await captureFile(join(filesDir, file.bucket, file.id), temp);
          if (sha256 !== file.sha256) throw new BedrockError("BACKUP_CHECKSUM", `File ${file.id} does not match its metadata.`, "Repair the file before backing up; retry if it was deleted during backup.");
          await target.put(key, body);
        }
        manifest.files[file.id] = file.sha256;
      }
    }
    if (directories) Object.assign(manifest, await snapshotDirectories(target, base, dirname(databasePath), directories, temp));
    await target.put(manifest.db, Bun.file(gzipPath));
    // Publishing last keeps incomplete uploads invisible to restore.
    await target.put(`${base}manifests/${filename}.json`, new TextEncoder().encode(JSON.stringify(manifest)));
    return manifest;
  } catch (error) { throw asBedrockError(error, "BACKUP_FAILED", "Check the backup target and retry.", databasePath); } finally { source?.close(); copy?.close(); }
}

try { port.postMessage({ manifest: await snapshot(workerData) }); }
catch (error) { port.postMessage({ error: snapshotError(error) }); }
finally { port.close(); }
