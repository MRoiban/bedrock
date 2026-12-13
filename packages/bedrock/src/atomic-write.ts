import { open, rename, rm } from "node:fs/promises";
import { privateFile } from "./private-file";

export async function atomicWrite(path: string, value: string, mode = 0o600) {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  const file = await open(temporary, "wx", mode);
  try {
    await file.writeFile(value);
    await file.close();
    if (process.platform === "win32" && mode === 0o600) await privateFile(temporary);
    await rename(temporary, path);
  } catch (error) {
    await file.close().catch(() => {});
    await rm(temporary, { force: true });
    throw error;
  }
}
