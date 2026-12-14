import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { tempDirectory } from "../../test/helpers";
import { openDaemonDatabase } from "../daemon/db";
import { Supervisor } from "../daemon/supervisor";
import { Releases } from "../daemon/releases";
import { BedrockError } from "../error";
import { createBackups, fsTarget, prune, restoreData, snapshot } from "./index";
import { installSnapshot } from "./swap";
import { snapshotDirectories } from "./directories";
import { sha256 } from "./snapshot";

async function setup() {
  const temp = tempDirectory(), home = join(temp.dir, "home");
  const db = await openDaemonDatabase(home);
  const supervisor = new Supervisor(home, db, "test");
  const target = fsTarget(join(temp.dir, "target"));
  const backups = createBackups(home, db, new Releases(home, db, supervisor), target);
  const dir = join(home, "pebbles/notes"), data = join(dir, "data"), release = join(dir, "release");
  await mkdir(data, { recursive: true });
  const sql = new Database(join(data, "db.sqlite"));
  sql.exec("CREATE TABLE notes (id INTEGER); INSERT INTO notes VALUES(42)");
  sql.close();
  await Bun.write(join(release, ".bedrock-backup.json"), "null");
  db.save({ name: "notes", release, previous_release: null, status: "stopped" });
  const first = await snapshot(target, "notes", join(data, "db.sqlite"));
  return { data, dir, db, supervisor, target, backups, first, state: Bun.file(join(home, "backup-state.json")),
    async close() { await backups.stop(); await supervisor.shutdown(); db.close(); temp.cleanup(); } };
}

test("a missing directory restores without a marker, but an interrupted swap preserves the old pointer", async () => {
  const f = await setup();
  try {
    const old = f.data + ".before-restore-original", marker = f.data + ".restore-pending";
    await rename(f.data, old);
    await Bun.write(marker, old);
    f.db.status("notes", "running");
    await expect(f.backups.restore("notes")).rejects.toMatchObject({ code: "RESTORE_INTERRUPTED" });
    expect(f.db.get("notes")?.status).toBe("running");
    expect(await Bun.file(marker).text()).toBe(old);
    expect(await Bun.file(join(old, "db.sqlite")).exists()).toBe(true);
    await f.supervisor.restore();
    expect(f.db.get("notes")?.status).toBe("crashed");
    expect(f.supervisor.nextRetryAt("notes")).toBeNull();
    await rm(marker);
    expect((await restoreData(f.target, "notes", f.data + "/")).previous).toBeNull();
    expect(await Bun.file(marker).exists()).toBe(false);
    const db = new Database(join(f.data, "db.sqlite"), { readonly: true });
    try { expect(db.query("SELECT id FROM notes").get()).toEqual({ id: 42 }); } finally { db.close(); }
    await expect(installSnapshot(f.data + ".missing", f.data)).rejects.toThrow();
    expect(await Bun.file(marker).exists()).toBe(false);
    expect(await Bun.file(join(f.data, "db.sqlite")).exists()).toBe(true);
  } finally { await f.close(); }
});

test("pruning failure leaves a fresh publication and does not multiply healthy snapshots", async () => {
  const f = await setup();
  try {
    const bad = "pebbles/notes/manifests/unreadable.json";
    await f.target.put(bad, new TextEncoder().encode("{"));
    await expect(f.backups.run()).rejects.toMatchObject({ code: "BACKUP_CORRUPT" });
    const before = await f.state.json();
    expect(before.lastFullSuccess).toBeGreaterThan(0);
    expect(before.warnings.notes).toMatchObject({ code: "BACKUP_CORRUPT", phase: "prune" });
    const keys = await f.target.list("pebbles/notes/db/");
    await f.backups.run(undefined, true);
    expect(await f.target.list("pebbles/notes/db/")).toEqual(keys);
    expect((await f.state.json()).pebbles.notes).toBe(before.pebbles.notes);
    await f.target.delete(bad);
    const newest = (await f.backups.list("notes"))[0]!;
    await f.target.put(bad, new TextEncoder().encode(JSON.stringify({ ...newest, timestamp: "2001-01-01T00:00:00Z" })));
    await prune(f.target, "notes", 1);
    expect(await f.target.exists(newest.db)).toBe(true);
    await f.backups.run();
    expect((await f.state.json()).warnings).toEqual({});
  } finally { await f.close(); }
});

for (const status of ["running", "idle"] as const) test(`a failed post-restore launch retries a previously ${status} pebble`, async () => {
  const f = await setup();
  try {
    f.db.status("notes", status);
    f.supervisor.launch = async () => { throw new BedrockError("PEBBLE_LOAD_FAILED", "test", "test"); };
    await expect(f.backups.restore("notes")).rejects.toMatchObject({
      code: "RESTORE_START_FAILED", data: { timestamp: f.first.timestamp, previous: expect.stringContaining(".before-restore-") },
    });
    expect(f.db.get("notes")?.status).toBe("restarting");
    expect(f.supervisor.nextRetryAt("notes")).toBeNumber();
  } finally { await f.close(); }
});

test("large unchanged files need no staging and a concurrent edit uses the actual staged digest", async () => {
  const temp = tempDirectory();
  try {
    const file = join(temp.dir, "docs/big"), stage = join(temp.dir, "stage");
    await mkdir(stage);
    const bytes = new Uint8Array(1024 * 1024 + 1);
    await Bun.write(file, bytes);
    let puts = 0;
    const run = (exists: (key: string) => Promise<boolean>) => snapshotDirectories({
      exists, put: async (key, body) => {
        puts++;
        expect(key).toBe("files/" + sha256(bytes));
        expect(body instanceof Blob && sha256(await body.bytes())).toBe(sha256(bytes));
      },
    }, "", temp.dir, { directories: ["docs"] }, stage);
    await run(async () => true);
    expect(puts).toBe(0);
    expect(await readdir(stage)).toHaveLength(0);
    await run(async () => { bytes[0] = 1; await Bun.write(file, bytes); return false; });
    expect(puts).toBe(1);
    expect(await readdir(stage)).toEqual(["blob"]);
  } finally { temp.cleanup(); }
});
