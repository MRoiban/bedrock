import { stat } from "node:fs/promises";
import { join } from "node:path";
import { requireSpace } from "../disk";
import { BedrockError } from "../error";

const TIMEOUT_MS = 10 * 60_000;

/** Copies a live pebble's database and buckets into an empty directory without pausing it or the daemon. */
export async function copyPebbleData(from: string, to: string) {
  const size = (await stat(join(from, "db.sqlite")).catch(() => null))?.size;
  if (size === undefined) return;
  await requireSpace(to, size);
  const worker = new Worker(new URL("./preview-worker.ts", import.meta.url).href, { smol: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = (reason: string) => reject(new BedrockError("PREVIEW_COPY_FAILED", "Could not copy the pebble's data for the preview.", "Check disk space and the pebble's database, then retry. Production is unchanged.", reason));
      timer = setTimeout(() => fail("The copy took longer than ten minutes."), TIMEOUT_MS);
      worker.onmessage = ({ data }) => data === "done" ? resolve() : fail(data.error);
      worker.onerror = event => { event.preventDefault(); fail(event.message); };
      worker.addEventListener("close", () => fail("The copy worker exited early."));
      worker.postMessage({ from, to });
    });
  } finally { clearTimeout(timer); worker.terminate(); }
}
