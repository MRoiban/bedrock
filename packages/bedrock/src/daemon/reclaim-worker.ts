import { closeSync, constants, openSync, writeSync } from "node:fs";

declare const self: Worker;
self.onmessage = ({ data }: MessageEvent<{ path: string; bytes: number }>) => {
  self.postMessage(reclaim(data.path, data.bytes));
};

function reclaim(path: string, bytes: number): ReclaimReply {
  let fd: number | undefined;
  try {
    // Reclaim blocks the writer for seconds. O_WRONLY also avoids recreating a
    // removed cgroup's control file, and swappiness=200 preserves file caches.
    fd = openSync(path, constants.O_WRONLY);
    writeSync(fd, `${bytes} swappiness=200`);
    return { partial: false };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EAGAIN" ? { partial: true } : { error: String(error) };
  } finally { if (fd !== undefined) closeSync(fd); }
}

export type ReclaimReply = { partial: boolean } | { error: string };
