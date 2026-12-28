import { isPreview } from "../preview";
import { backupState as readBackupState } from "../backup/state";
import { diskSpace } from "../disk";
import { statfs } from "node:fs/promises";
import { join } from "node:path";
import { openDataRoot, readConfig } from "../daemon/config";
import { Cloudflare } from "../tunnel/client";
import { tunnelStatus } from "../tunnel";
import { cloudflaredBinary } from "../tunnel/supervisor";
import { BedrockError } from "../error";
import { linkChecks } from "../links";
import { sourceCheckout } from "../version";
import { bundlerPlugin } from "../runtime/bundler";
import { routingProblem } from "../runtime/routing";

export interface Check { name: string; status: "pass" | "warn" | "fail"; message: string; hint: string; skipped?: boolean }
export async function doctor(home: string, options: { fetch?: typeof fetch; apiToken?: string; cloudflare?: Cloudflare; binary?: () => string; disk?: typeof statfs; version?: string; checkout?: string | null; cwd?: string; bunGlobal?: string } = {}): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (name: string, status: Check["status"], message: string, hint: string, skipped = false) => { checks.push({ name, status, message, hint, ...(skipped ? { skipped } : {}) }); };
  const fetcher = options.fetch ?? fetch;
  const version = options.version ?? Bun.version;
  const problem = routingProblem(version);
  add("bun", problem ? "fail" : "pass", problem?.message ?? `Bun ${version}`, problem?.hint ?? "Use Bun 1.2.3 or later for HTTP routing.");
  const checkout = options.checkout === undefined ? await sourceCheckout() : options.checkout;
  if (checkout) checks.push(...await linkChecks(checkout, options.cwd ?? process.cwd(), options.bunGlobal));
  checks.push(...await bunfigChecks(options.cwd ?? process.cwd()));
  const config = await readConfig(home).catch(error => { add("config", "fail", "Configuration is missing or invalid.", error.hint ?? "Run bedrock setup."); return null; });
  if (config) {
    add("config", "pass", "Configuration is valid.", "Use bedrock setup to update configuration.");
    add("domain", config.domain !== "localhost" && config.domain.includes(".") ? "pass" : "fail", `Domain: ${config.domain}`, "Set a public domain before tunnel setup.");
    add("creators", config.creators.length ? "pass" : "fail", `${config.creators.length} creator(s).`, "Set at least one creator email in config.json.");
    add("google", config.google ? "pass" : "warn", config.google ? "Google OAuth configured." : "Google OAuth is not configured.", "Run bedrock setup google.");
  } else for (const name of ["domain", "creators", "google"]) add(name, "warn", "Skipped: configuration unavailable.", "Repair config.json and retry doctor.", true);
  let status: { features?: string[]; tunnel: { running: boolean }; pebbles: { name: string; status: string; healthy: boolean }[] } | null = null;
  try {
    const state = await Bun.file(join(home, "daemon.json")).json().catch(() => null);
    const port = state?.port ?? config?.port;
    const token = (await Bun.file(join(home, "admin-token")).text()).trim();
    const response = await fetcher(`http://127.0.0.1:${port}/api/status`, { headers: { host: `bedrock.localhost:${port}`, authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error("daemon unreachable");
    status = (await response.json()).value;
    if (!status || !Array.isArray(status.pebbles)) throw new Error("invalid status");
    add("daemon-features", status.features?.includes("sockets") && status.features?.includes("services") ? "pass" : "warn", `Daemon features: ${status.features?.join(", ") ?? "not reported (old daemon)"}.`, "Run bedrock self-update --remote to update the server.");
    add("daemon", "pass", "Local daemon is reachable.", "Use bedrock service status to inspect automatic startup.");
  } catch { add("daemon", "fail", "Local daemon is unreachable.", "Run bedrock daemon or bedrock service install."); }
  if (config?.backup) {
    const state = await readBackupState(home, config.backup);
    const successes = [state?.daemon ?? 0, ...(status?.pebbles ?? []).filter(pebble => !isPreview(pebble.name)).map(pebble => state?.pebbles?.[pebble.name] ?? 0)];
    const oldest = Math.min(...successes);
    const age = oldest ? Date.now() - oldest : Infinity;
    for (const [name, warning] of Object.entries(state?.warnings ?? {})) add(`backup:${name}`, "warn", (warning as { message: string }).message, (warning as { hint: string }).hint);
    add("backup", age <= 2 * (config.backup.intervalMinutes ?? 60) * 60000 ? "pass" : "warn", Number.isFinite(age) ? `Oldest latest backup: ${Math.floor(age / 60000)} minutes ago.` : "Some data has no successful backup recorded.", "Run bedrock backup run; check the daemon logs and backup target.");
  } else add("backup", "warn", "Backups are not configured.", "Run bedrock backup setup --dir <path> or configure R2.");
  try { add("cloudflared-installed", "pass", (options.binary ?? cloudflaredBinary)(), "Keep cloudflared updated with your OS package manager."); }
  catch (error) { add("cloudflared-installed", "fail", "cloudflared is missing.", error instanceof BedrockError ? error.hint : "Install cloudflared."); }
  add("cloudflared-running", status?.tunnel.running ? "pass" : "warn", status?.tunnel.running ? "cloudflared is running." : "cloudflared is not running.", "Run tunnel setup, then restart the daemon; inspect logs/cloudflared.log.");
  const apiToken = options.apiToken ?? process.env.CLOUDFLARE_API_TOKEN;
  if (config && (config.cloudflare?.mode === "local" || apiToken || options.cloudflare)) {
    try {
      const tunnel = await tunnelStatus(home, options.cloudflare ?? (apiToken ? new Cloudflare(apiToken) : undefined));
      if ("extraIngress" in tunnel) {
        const extras = [...tunnel.extraIngress.map(rule => `${rule.hostname} → ${rule.service}`), ...tunnel.unrecognized];
        const ok = tunnel.matches && tunnel.tokenStored;
        add("tunnel", !ok ? "fail" : extras.length ? "warn" : "pass", !ok ? "Local tunnel config.yml or credentials are missing or differ." : extras.length ? `Local tunnel configuration matches, plus rules Bedrock does not manage: ${extras.join("; ")}.` : "Local tunnel configuration matches.",
          !ok ? "Run bedrock setup cloudflare to regenerate cloudflared/config.yml; extra hostname rules are kept." : "Extra rules bypass the daemon's access checks; make sure each target does its own authentication.");
      } else add("tunnel", "matches" in tunnel && tunnel.matches && tunnel.tokenStored ? "pass" : "fail", "matches" in tunnel && tunnel.matches ? "Remote tunnel configuration matches." : "Remote tunnel configuration is missing or differs.", "Repeat bedrock tunnel setup with the correct account and zone IDs.");
    } catch (error) { add("tunnel", error instanceof BedrockError && error.code === "CLOUDFLARE_OFFLINE" ? "warn" : "fail", "Could not verify remote tunnel configuration.", error instanceof BedrockError ? error.hint : "Check your API token and internet connection."); }
  } else add("tunnel", "warn", "Skipped: no Cloudflare API token or valid configuration.", "Set CLOUDFLARE_API_TOKEN to verify remote configuration.", true);
  if (config && config.domain !== "localhost") {
    try {
      const url = new URL("https://cloudflare-dns.com/dns-query");
      url.searchParams.set("name", `bedrock-doctor-${crypto.randomUUID()}.${config.domain}`);
      url.searchParams.set("type", "A");
      const response = await fetcher(url, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(3000) });
      if (!response.ok) throw new Error("DoH unavailable");
      const answer = await response.json();
      add("dns", answer.Status === 0 && answer.Answer?.some((record: { type: number }) => record.type === 1) ? "pass" : "fail", answer.Answer?.length ? "Wildcard DNS resolves." : "Wildcard DNS does not resolve.", "Repeat tunnel setup and allow DNS propagation.");
    } catch { add("dns", "warn", "Skipped: DNS-over-HTTPS is unavailable (offline).", "Check internet connectivity and retry doctor.", true); }
  } else add("dns", "warn", "Skipped: no public domain.", "Configure a public domain and tunnel.", true);
  try {
    const space = await diskSpace(home, options.disk ?? statfs);
    add("disk", space.warning ? "warn" : "pass", `${home}: ${space.free} bytes free of ${space.total} bytes.`, "Free space when below 1 GiB or 5% for deployments and databases.");
  } catch { add("disk", "warn", "Could not inspect free disk space.", "Check BEDROCK_HOME exists and is readable."); }
  if (config?.dataDir) {
    try {
      const root = await openDataRoot(home, config);
      const space = await diskSpace(root, options.disk ?? statfs);
      add("data-dir", space.warning ? "warn" : "pass", `Pebble data in ${root}: ${space.free} bytes free of ${space.total} bytes.`, "Free space when below 1 GiB or 5% on the data disk.");
    } catch (error) { add("data-dir", "fail", `Pebble data directory ${config.dataDir} is unavailable.`, error instanceof BedrockError ? error.hint : "Mount the data disk."); }
  }
  // Sleeping and intentionally stopped pebbles need no live health check.
  if (status) for (const pebble of status.pebbles) add(`pebble:${pebble.name}`, pebble.healthy || ["stopped", "idle"].includes(pebble.status) ? "pass" : "fail", `${pebble.name}: ${pebble.status}${["stopped", "idle"].includes(pebble.status) ? "" : pebble.healthy ? ", healthy" : ", unhealthy"}`, pebble.status === "idle" ? "It wakes on the next request." : pebble.status === "stopped" ? `Start it with bedrock start ${pebble.name}.` : `Inspect bedrock logs ${pebble.name}; restart or redeploy it.`);
  else add("pebbles", "warn", "Skipped: daemon unavailable.", "Start the daemon and retry doctor.", true);
  return checks;
}

// A pebble's own bunfig.toml replaces the one Bedrock runs pebbles with, so it must load the bundler plugin itself.
export async function bunfigChecks(cwd: string): Promise<Check[]> {
  const file = Bun.file(join(cwd, "bunfig.toml"));
  if (!await Bun.file(join(cwd, "pebble.ts")).exists() || !await file.exists()) return [];
  let plugins: unknown;
  try { plugins = (Bun.TOML.parse(await file.text()) as { serve?: { static?: { plugins?: unknown } } }).serve?.static?.plugins; } catch { /* Reported as missing below. */ }
  if (Array.isArray(plugins) && plugins.includes(bundlerPlugin)) return [{ name: "pebble-bunfig", status: "pass", message: `bunfig.toml loads ${bundlerPlugin}.`, hint: "Keep it in [serve.static] plugins." }];
  return [{ name: "pebble-bunfig", status: "warn", message: `bunfig.toml does not load ${bundlerPlugin}, so React pages can bundle two Reacts and render blank.`, hint: `Add "${bundlerPlugin}" to [serve.static] plugins in bunfig.toml.` }];
}
