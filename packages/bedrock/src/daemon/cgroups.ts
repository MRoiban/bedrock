import { access, mkdir, readFile, readdir, rmdir, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ReclaimReply } from "./reclaim-worker";

export const QUIET_MEMORY_MS = 15 * 60_000;
const GiB = 1024 ** 3;
// Small enough that a request arriving mid-reclaim stops it after one step, even on a slow swap disk.
const RECLAIM_STEP = 16 * 1024 ** 2;
const RECLAIM_BUDGET_MS = 60_000;
const MAX_PARTIAL_STEPS = 3;
// Idle runtimes with timers and probes stay near 1-3% of a core; detached terminals and agents sit far above.
const BUSY_CPU_SHARE = 0.1;
const MAX_WAIT_FACTOR = 96;
export const emptyMemory = { resident: null, swapped: null, hibernated_at: null };
export interface ChildCgroup {
  path: string; attempted: boolean; activity: number; hibernatedAt: number | null;
  /** Last sweep that saw the child doing real CPU work without a request. */
  busyAt: number;
  cpu?: { usage: number; at: number };
  /** Multiplies the quiet period while reclaimed memory keeps coming straight back. */
  waitFactor: number;
  released?: { bytes: number; anon: number; at: number };
}
interface DetectionOptions { root?: string; proc?: string; platform?: string; dev?: boolean; log?: (message: string) => void }

export function meminfo(text: string, key: string) {
  const value = text.match(new RegExp(`^${key}:\\s+(\\d+) kB$`, "m"))?.[1];
  return value === undefined ? 0 : Number(value) * 1024;
}

export async function detectCgroups(options: DetectionOptions = {}): Promise<PebbleCgroups | undefined> {
  const log = options.log ?? console.warn;
  try {
    if ((options.platform ?? process.platform) !== "linux") throw new Error("Linux only");
    if (options.dev) throw new Error("development daemon");
    const proc = options.proc ?? "/proc";
    const membership = (await readFile(join(proc, "self/cgroup"), "utf8")).trim().match(/^0::(\/[^\n]*)$/)?.[1];
    if (!membership) throw new Error("cgroup v2 required");
    let root = join(options.root ?? "/sys/fs/cgroup", membership);
    // DelegateSubgroup places the service in a leaf; delegation belongs to its parent.
    if (basename(root) === "supervisor") root = dirname(root);
    const controllers = (await readFile(join(root, "cgroup.controllers"), "utf8")).split(/\s+/);
    if (!controllers.includes("memory")) throw new Error("memory controller unavailable");
    for (const file of ["cgroup.procs", "cgroup.subtree_control", "memory.reclaim"]) await access(join(root, file), constants.W_OK);
    await access(join(root, "memory.swap.current"), constants.R_OK);
    const memory = await readFile(join(proc, "meminfo"), "utf8");
    const high = Math.max(GiB, Math.floor(meminfo(memory, "MemTotal") / 4));
    await mkdir(join(root, "supervisor"), { recursive: true });
    // Older units/scopes start in the delegation root. Move all its processes,
    // including an inherited cloudflared, before enabling a domain controller.
    for (const pid of (await readFile(join(root, "cgroup.procs"), "utf8")).trim().split(/\s+/).filter(Boolean)) {
      try { await writeFile(join(root, "supervisor/cgroup.procs"), pid); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    await writeFile(join(root, "cgroup.subtree_control"), "+memory");
    const pebbles = join(root, "pebbles");
    await mkdir(pebbles, { recursive: true });
    await writeFile(join(pebbles, "cgroup.subtree_control"), "+memory");
    const cgroups = new PebbleCgroups(pebbles, proc, high);
    await cgroups.clean();
    return cgroups;
  } catch (error) {
    log(`Pebble memory hibernation disabled: ${(error as Error).message}`);
    return;
  }
}

export class PebbleCgroups {
  private busy = false;
  private warned = false;
  constructor(readonly root: string, private readonly proc: string, readonly high: number) {}
  async clean() {
    for (const name of await readdir(this.root)) {
      if (/^[a-z0-9-]+-[a-f0-9-]{36}$/.test(name)) await rmdir(join(this.root, name)).catch(() => {});
    }
  }
  async create(name: string): Promise<ChildCgroup | undefined> {
    const path = join(this.root, `${name}-${crypto.randomUUID()}`);
    try {
      await mkdir(path);
      await writeFile(join(path, "memory.high"), String(this.high));
      return { path, attempted: false, activity: 0, hibernatedAt: null, busyAt: 0, waitFactor: 1 };
    } catch {
      await rmdir(path).catch(() => {});
      this.warn();
      return;
    }
  }
  async remove(group: ChildCgroup) { await rmdir(group.path).catch(() => {}); }
  command(group: ChildCgroup | undefined, command: string[]) {
    // Joining is best effort: a pebble must still start if its cgroup vanished or refuses the pid.
    return group ? ["/bin/sh", "-c", 'echo $$ > "$0" 2>/dev/null; exec "$@"', join(group.path, "cgroup.procs"), ...command] : command;
  }
  activity(group?: ChildCgroup) {
    if (!group) return;
    group.activity++;
    group.attempted = false;
    group.hibernatedAt = null;
  }
  async status(group?: ChildCgroup) {
    if (!group) return { ...emptyMemory };
    try {
      const [resident, swapped] = await Promise.all(["memory.current", "memory.swap.current"].map(file => readFile(join(group.path, file), "utf8").then(Number)));
      if (!Number.isFinite(resident) || !Number.isFinite(swapped)) return { ...emptyMemory };
      return { resident: resident!, swapped: swapped!, hibernated_at: group.hibernatedAt };
    } catch { return { ...emptyMemory }; }
  }
  /** Called every sweep. Requests alone cannot show detached work or reclaim that did not pay off. */
  async observe(group: ChildCgroup, quietMs: number, now = Date.now()) {
    const usage = await readStat(group.path, "cpu.stat", "usage_usec");
    if (usage !== undefined) {
      const last = group.cpu;
      if (last && now > last.at && (usage - last.usage) / 1000 / (now - last.at) >= BUSY_CPU_SHARE) group.busyAt = now;
      group.cpu = { usage, at: now };
    }
    const released = group.released;
    if (!released) return;
    const anon = await readStat(group.path, "memory.stat", "anon");
    if (anon === undefined || group.released !== released) return;
    if (anon - released.anon > released.bytes / 2) {
      // Swapping out memory that is needed again within the hour only moves it through the disk twice.
      group.waitFactor = Math.min(MAX_WAIT_FACTOR, group.waitFactor * 4);
      delete group.released;
    } else if (now - released.at > quietMs * 4) {
      group.waitFactor = 1;
      delete group.released;
    }
  }
  async hibernate(group: ChildCgroup, quiet: () => boolean) {
    if (this.busy || group.attempted || !quiet()) return;
    this.busy = true;
    try {
      const [stat, memory] = await Promise.all([readFile(join(group.path, "memory.stat"), "utf8"), readFile(join(this.proc, "meminfo"), "utf8")]);
      const anon = Number(stat.match(/^anon (\d+)$/m)?.[1] ?? 0);
      // Budget uncompressed bytes, reserving at least 256 MiB for other users.
      if (!anon || meminfo(memory, "SwapFree") < anon + Math.max(256 * 1024 ** 2, anon / 4) || !quiet() || group.attempted) return;
      group.attempted = true;
      const activity = group.activity;
      const undisturbed = () => group.activity === activity && quiet();
      await reclaim(group.path, anon, undisturbed);
      const left = await readStat(group.path, "memory.stat", "anon");
      if (left !== undefined && left < anon) group.released = { bytes: anon - left, anon: left, at: Date.now() };
      if (group.activity === activity) group.hibernatedAt = Date.now();
    } catch { this.warn(); }
    finally { this.busy = false; }
  }
  private warn() {
    if (!this.warned) console.warn("Pebble memory hibernation unavailable for a child; continuing without reclaim.");
    this.warned = true;
  }
}

async function readStat(path: string, file: string, key: string) {
  const text = await readFile(join(path, file), "utf8").catch(() => "");
  const value = text.match(new RegExp(`^${key} (\\d+)$`, "m"))?.[1];
  return value === undefined ? undefined : Number(value);
}

/**
 * The kernel write cannot be cancelled, and terminating a Worker inside it leaks the descriptor and
 * lets the next reclaim run alongside it. So stop between steps and always wait for the current one.
 */
async function reclaim(path: string, bytes: number, undisturbed: () => boolean) {
  const worker = new Worker(new URL("./reclaim-worker.ts", import.meta.url).href);
  // A stuck disk must not keep a stopping daemon alive. Web Worker types omit Bun's unref.
  (worker as Worker & { unref(): void }).unref();
  const deadline = Date.now() + RECLAIM_BUDGET_MS;
  try {
    let partial = 0;
    for (let left = bytes; left > 0 && partial < MAX_PARTIAL_STEPS && Date.now() < deadline && undisturbed(); left -= RECLAIM_STEP) {
      const reply = await step(worker, { path: join(path, "memory.reclaim"), bytes: Math.min(left, RECLAIM_STEP) });
      if ("error" in reply) throw new Error(reply.error);
      partial = reply.partial ? partial + 1 : 0;
    }
  } finally { worker.terminate(); }
}

function step(worker: Worker, request: { path: string; bytes: number }) {
  return new Promise<ReclaimReply>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<ReclaimReply>) => resolve(data);
    worker.onerror = event => { event.preventDefault(); reject(new Error(event.message)); };
    worker.postMessage(request);
  });
}
