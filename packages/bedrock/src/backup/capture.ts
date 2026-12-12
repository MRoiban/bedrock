import { createReadStream, createWriteStream } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

// The worker uploads serially. Stage one large object at a time so hashing and upload use exactly the same bytes.
export async function captureFile(path: string, temp?: string) {
  const file = Bun.file(path);
  const hash = new Bun.CryptoHasher("sha256");
  if (!temp || file.size <= 1024 * 1024) {
    const body = new Uint8Array(await file.arrayBuffer());
    return { body, size: body.length, sha256: hash.update(body).digest("hex") };
  }
  const staged = join(temp, "blob");
  let size = 0;
  await pipeline(createReadStream(path), async function* (stream) {
    for await (const chunk of stream) {
      hash.update(chunk);
      size += chunk.length;
      yield chunk;
    }
  }, createWriteStream(staged));
  return { body: Bun.file(staged), size, sha256: hash.digest("hex") };
}
