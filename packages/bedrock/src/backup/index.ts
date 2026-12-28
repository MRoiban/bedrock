import { isPreview } from "../preview";
import { backupState, destinationKey } from "./state";
import type { DirectoryBackup } from "../config/hosting";
import { join, resolve } from "node:path";
import { atomicWrite, pebbleDataDir, readConfig } from "../daemon/config";
import type { DaemonDatabase } from "../daemon/db";
import type { Releases } from "../daemon/releases";
import { BedrockError, asBedrockError } from "../error";
import { fsTarget, r2Target, type BackupTarget } from "./target";
import { checkDestination } from "./swap";
import { DEFAULT_KEEP, manifests, prune, restoreManifest, selectManifest } from "./snapshot";
import { snapshotInWorker } from "./snapshot-thread";
export { fsTarget, r2Target } from "./target";
export { snapshot, manifests, prune, restoreData } from "./snapshot";
export type { BackupTarget } from "./target";

export type BackupConfig = ({ type: "fs"; directory: string } | { type: "r2"; account: string; bucket: string }) & { intervalMinutes?: number; keep?: number };
export function validateBackup(config: BackupConfig) {
  const invalid = () => { throw new BedrockError("INVALID_BACKUP_CONFIG", "Invalid backup target or retention settings.", "Use backup setup --dir <path> or complete R2 flags; --interval-minutes must be positive and --keep a whole number of at least 1."); };
  if (!config || !["fs", "r2"].includes(config.type)) invalid();
  if (config.type === "fs" && (typeof config.directory !== "string" || !config.directory) || config.type === "r2" && (!/^[a-f0-9]{32}$/.test(config.account) || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(config.bucket))) invalid();
  if (!Number.isFinite(config.intervalMinutes ?? 60) || (config.intervalMinutes ?? 60) <= 0 || !Number.isInteger(config.keep ?? DEFAULT_KEEP) || (config.keep ?? DEFAULT_KEEP) < 1) invalid();
  return config;
}
export async function backupSetup(home: string, backup: BackupConfig, credentials?: { accessKeyId: string; secretAccessKey: string }) {
  validateBackup(backup);
  const config = await readConfig(home);
  if (backup.type === "r2") {
    if (typeof credentials?.accessKeyId !== "string" || !credentials.accessKeyId || typeof credentials.secretAccessKey !== "string" || !credentials.secretAccessKey) throw new BedrockError("BACKUP_CREDENTIALS_MISSING", "R2 credentials are required.", "Pass an access key ID and secret key to backup setup.");
    await atomicWrite(join(home, "backup-credentials"), JSON.stringify(credentials) + "\n");
  }
  const old = config.backup;
  config.backup = backup.type === "fs" ? { ...backup, directory: resolve(backup.directory) } : backup;
  if (!old || destinationKey(old) !== destinationKey(config.backup)) {
    await atomicWrite(join(home, "backup-state.json"), JSON.stringify({ destination: destinationKey(config.backup), pebbles: {} }));
  }
  await atomicWrite(join(home, "config.json"), JSON.stringify(config, null, 2) + "\n");
  return { configured: true, target: config.backup, hint: "The daemon reads these settings on its next backup check (within one minute)." };
}
async function configuredTarget(home: string) {
  const config = (await readConfig(home)).backup;
  if (!config) throw new BedrockError("BACKUP_NOT_CONFIGURED", "No backup target is configured.", "Run bedrock backup setup --dir <path> or use the R2 flags.");
  validateBackup(config);
  if (config.type === "fs") return { config, target: fsTarget(config.directory), workerTarget: config };
  const credentials = await Bun.file(join(home, "backup-credentials")).json().catch(() => null);
  if (typeof credentials?.accessKeyId !== "string" || !credentials.accessKeyId || typeof credentials.secretAccessKey !== "string" || !credentials.secretAccessKey) throw new BedrockError("BACKUP_CREDENTIALS_MISSING", "R2 credentials are missing.", "Repeat bedrock backup setup on this server.");
  const workerTarget = { ...config, accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey };
  return { config, target: r2Target(workerTarget), workerTarget };
}

// Only the child can safely execute a release’s top-level code.
async function directoryBackup(release: string): Promise<DirectoryBackup | undefined> {
  const file = Bun.file(join(release, ".bedrock-backup.json"));
  if (await file.exists()) return await file.json() ?? undefined;
  throw new BedrockError("BACKUP_METADATA_MISSING", "This release lacks backup metadata.", "Start this release once to record its backup directories, then retry.");
}

export function createBackups(home: string, db: DaemonDatabase, releases: Releases, targetOverride?: BackupTarget) {
  let active: Promise<unknown> | undefined;
  let stopping = false;
  const shutdown = new AbortController();
  let lastAttempt = 0, lastTarget = "";
  let timer: ReturnType<typeof setInterval> | undefined;
  async function exclusive<T>(action: () => Promise<T>) {
    if (stopping || active) throw new BedrockError("BACKUP_BUSY", "A backup operation is running or shutting down.", "Wait for it to finish, then retry.");
    const work = Promise.resolve().then(action);
    active = work;
    try { return await work; } catch (error) { throw asBedrockError(error, "BACKUP_FAILED", "Check the backup target, credentials, disk space, and daemon logs."); }
    finally { active = undefined; }
  }
  const target = async () => targetOverride ? { config: undefined, target: targetOverride, workerTarget: undefined } : configuredTarget(home);
  async function run(name?: string, scheduled = false) {
    return exclusive(async () => {
      const { config, target: destination, workerTarget } = await target();
      const result = [];
      const destinationId = config ? destinationKey(config) : "test";
      const statePath = join(home, "backup-state.json");
      const state = await Bun.file(statePath).json().catch(() => null);
      const next = state?.destination && state.destination !== destinationId ? {} : state ?? {};
      next.destination = destinationId;
      next.pebbles ??= {};
      next.warnings ??= {};
      let failed = false;
      let firstError: BedrockError | undefined;
      const save = () => atomicWrite(statePath, JSON.stringify(next) + "\n");
      const names = name ? [name] : db.list().map(record => record.name).filter(name => !isPreview(name));
      const interval = (config?.intervalMinutes ?? 60) * 60000;
      const start = Date.now();
      for (const pebble of [...names, "_daemon"]) {
        // Retrying one broken target must not prune healthy recovery history five minutes at a time.
        const last = pebble === "_daemon" ? next.daemon : next.pebbles[pebble];
        const warning = next.warnings[pebble];
        if (scheduled && last && start - last < interval && (!warning || warning.phase === "prune")) continue;
        try {
          const value = pebble === "_daemon"
            ? await snapshotInWorker(destination, { name: pebble, databasePath: join(home, "bedrock.sqlite"), now: new Date() }, shutdown.signal, workerTarget)
            : await releases.exclusive(pebble, async () => {
                const record = releases.record(pebble);
                const data = pebbleDataDir(releases.supervisor.dataRoot, pebble);
                return snapshotInWorker(destination, { name: pebble, databasePath: join(data, "db.sqlite"), filesDir: join(data, "files"), now: new Date(), directories: await directoryBackup(record.release) }, shutdown.signal, workerTarget);
              });
          result.push(value);
          next.lastSuccess = Date.now();
          if (pebble === "_daemon") next.daemon = next.lastSuccess;
          else next.pebbles[pebble] = next.lastSuccess;
          delete next.warnings[pebble];
        } catch (error) {
          const typed = asBedrockError(error);
          if (shutdown.signal.aborted) throw typed;
          failed = true;
          if (typed.code !== "DISK_FULL") firstError ??= typed;
          next.warnings[pebble] = typed.toJSON();
          console.warn(`Backup skipped for ${pebble}`, typed.toJSON());
          result.push({ skipped: pebble, warning: typed.toJSON() });
          await save();
          continue;
        }
        // A published manifest remains a usable restore point even if retention fails.
        await save();
        try { await prune(destination, pebble, config?.keep); }
        catch (error) {
          const cause = asBedrockError(error, "BACKUP_PRUNE_FAILED", "Inspect backup retention and retry cleanup.");
          const typed = new BedrockError(cause.code, `Backup published for ${pebble}, but pruning failed. ${cause.message}`, cause.hint);
          firstError ??= typed;
          next.warnings[pebble] = { ...typed.toJSON(), phase: "prune" };
          console.warn(`Backup published but pruning failed for ${pebble}`, typed.toJSON());
          await save();
        }
      }
      if (!name && !failed) {
        next.lastFullSuccess = Math.min(next.daemon, ...names.map(n => next.pebbles[n]));
        await save();
      }
      if (firstError) throw firstError;
      return result;
    });
  }
  return {
    run,
    async list(name: string) { if (name !== "_daemon") releases.record(name); return (await manifests((await target()).target, name)).map(entry => entry.manifest).sort((a, b) => b.timestamp.localeCompare(a.timestamp)); },
    async restore(name: string, at?: string) {
      return exclusive(() => releases.exclusive(name, async () => {
        const record = releases.record(name);
        const destination = (await target()).target;
        const manifest = await selectManifest(destination, name, at);
        const root = resolve(pebbleDataDir(releases.supervisor.dataRoot, name));
        await checkDestination(root);
        await releases.supervisor.stop(name);
        // A failed launch after a restore must keep retrying for a previously supervised release.
        const restart = () => releases.supervisor.start(record.status === "running" || record.status === "idle" ? { ...record, status: "restarting" } : record);
        let result;
        try {
          result = await restoreManifest(destination, name, root, manifest);
        } catch (error) {
          // A failed disaster recovery must never initialize an empty replacement.
          if (asBedrockError(error).code === "RESTORE_INTERRUPTED" || !await Bun.file(join(root, "db.sqlite")).exists()) throw error;
          if (record.status === "idle") db.status(name, "idle");
          else if (record.status !== "stopped") {
            try { await restart(); }
            catch (startError) {
              throw new BedrockError("RESTORE_RESTART_FAILED", `${asBedrockError(error).message} Restart also failed: ${asBedrockError(startError).message}`, "Inspect the preserved data and logs before restarting.");
            }
          }
          throw error;
        }
        try { await restart(); }
        catch (error) {
          throw new BedrockError("RESTORE_START_FAILED",
            `Backup ${result.timestamp} was installed, but startup failed. ${asBedrockError(error).message}`,
            `Check bedrock logs ${name} and bedrock status before retrying.${result.previous ? " Previous data is in " + result.previous : ""}`,
            undefined, { data: result });
        }
        return result;
      }));
    },
    start() {
      async function tick() {
        if (stopping || active) return;
        const config = (await readConfig(home)).backup;
        if (!config) return;
        const key = destinationKey(config);
        if (key !== lastTarget) { lastTarget = key; lastAttempt = 0; }
        const state = await backupState(home, config);
        if (Date.now() - (state?.lastFullSuccess ?? 0) < (config.intervalMinutes ?? 60) * 60000 || Date.now() - lastAttempt < Math.min(config.intervalMinutes ?? 60, 5) * 60000) return;
        lastAttempt = Date.now();
        await run(undefined, true);
      }
      const check = () => { void tick().catch(error => console.error("Backup failed", asBedrockError(error).toJSON())); };
      timer = setInterval(check, 60000); timer.unref(); check();
    },
    async stop() { stopping = true; clearInterval(timer); shutdown.abort(); await active?.catch(() => {}); },
  };
}
