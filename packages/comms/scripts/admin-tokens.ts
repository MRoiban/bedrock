import { chmod, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { AdminError } from "./admin-errors";

interface Entry { id: string; name: string; createdAt: number; pid: number; host: string; daemonUrl: string }
/** Only temporary admin tokens belong here. Client/inbound tokens must never be pruned. */
export class TokenJournal {
  constructor(readonly directory: string, readonly daemonUrl: string) {}
  async prepare() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
  }
  private path(id: string) { return join(this.directory, `${new Bun.CryptoHasher("sha256").update(id).digest("hex")}.json`); }
  async add(id: string, name: string) {
    const entry: Entry = { id, name, createdAt: Date.now(), pid: process.pid, host: hostname(), daemonUrl: this.daemonUrl };
    await writeFile(this.path(id), JSON.stringify(entry) + "\n", { mode: 0o600, flag: "wx" });
  }
  async remove(id: string) { await rm(this.path(id), { force: true }); }
  async prune(apply: boolean, revoke: (id: string) => Promise<void>) {
    await this.prepare();
    const stale: Entry[] = [];
    for (const file of await readdir(this.directory)) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
      let entry: Entry;
      try { entry = JSON.parse(await readFile(join(this.directory, file), "utf8")); }
      catch { throw new AdminError("INVALID_JOURNAL", "A temporary token journal entry is unreadable.", "Repair the private comms token journal before pruning; do not delete unknown live credentials."); }
      if (typeof entry.id !== "string" || typeof entry.name !== "string" || !entry.name.startsWith("comms admin: ") || !Number.isFinite(entry.createdAt) || !Number.isInteger(entry.pid) || entry.pid < 1)
        throw new AdminError("INVALID_JOURNAL", "A temporary token journal entry is invalid.", "Inspect the private token journal metadata before pruning.");
      if (entry.daemonUrl !== this.daemonUrl || Date.now() - entry.createdAt < 3_600_000) continue;
      if (entry.host === hostname()) {
        try { process.kill(entry.pid, 0); continue; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue; }
      }
      stale.push(entry);
    }
    if (apply) for (const entry of stale) { await revoke(entry.id); await this.remove(entry.id); }
    return { applied: apply, stale: stale.map(({ id, name, createdAt }) => ({ id, name, createdAt })),
      hint: "Only journaled temporary admin tokens older than one hour with no live local process are eligible. The daemon cannot list tokens; unknown mint outcomes and tokens from older CLI versions need owner inspection." };
  }
}
