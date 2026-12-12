import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { BedrockError } from "../error";
import type { BackupTarget } from "./target";

async function* read(target: BackupTarget, key: string) {
  const stream = target.stream?.(key);
  if (stream) yield* stream;
  else yield await target.get(key);
}

export async function verifiedBlob(target: BackupTarget, key: string) {
  if (!await target.exists(key)) return false;
  const hash = createHash("sha256");
  for await (const chunk of read(target, key)) hash.update(chunk);
  return hash.digest("hex") === key.split("/").at(-1);
}

export async function restoreObject(target: BackupTarget, key: string, path: string, digest: string, gzip = false, size?: number) {
  const hash = createHash("sha256");
  let length = 0;
  async function* checked(input: AsyncIterable<Uint8Array>) {
    for await (const bytes of input) {
      hash.update(bytes);
      length += bytes.length;
      yield bytes;
    }
  }
  const input = Readable.from(read(target, key));
  const output = createWriteStream(path, { flags: "wx" });
  if (gzip) await pipeline(input, createGunzip(), checked, output);
  else await pipeline(input, checked, output);
  if (hash.digest("hex") !== digest || (size !== undefined && length !== size)) {
    throw new BedrockError("BACKUP_CHECKSUM", `Checksum mismatch for ${key}.`, "Choose another snapshot or repair the object.");
  }
}
