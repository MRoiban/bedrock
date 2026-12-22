import { DISCORD_SECRETS } from "../src/discord-api";
import type { cloudflare, Fetch } from "./cloudflare";
export function channelSecrets(names: string[]) {
  const present = new Set(names);
  const rest = ["CF_ACCOUNT_ID", "CF_EMAIL_TOKEN"], relay = ["COMMS_MAIL_RELAY_URL", "COMMS_MAIL_RELAY_TOKEN"];
  const complete = (pair: string[]) => pair.every(name => present.has(name));
  const transport = complete(rest) ? "rest" : complete(relay) ? "relay" : null;
  const alternatives = [rest, relay].map(pair => pair.filter(name => !present.has(name)));
  const closest = alternatives[0]!.length <= alternatives[1]!.length ? alternatives[0]! : alternatives[1]!;
  return { email: { transport, alternatives }, poke: present.has("POKE_API_KEY"), ntfy: present.has("NTFY_TOPIC"),
    missingSecrets: [...(transport ? [] : closest), ...["POKE_API_KEY", "NTFY_TOPIC"].filter(name => !present.has(name))] };
}
type Check = { name: string; status: "ok" | "warn" | "fail" | "unknown"; hint: string };
export async function doctor(deps: {
  discord: () => Promise<any>; call: (name: string) => Promise<any>; health: () => Promise<any>; secrets: () => Promise<string[]>;
  cf: ReturnType<typeof cloudflare>; fetch: Fetch; workerUrl?: string;
}) {
  const checks: Check[] = [];
  const add = (name: string, status: Check["status"], hint: string) => checks.push({ name, status, hint });
  const [health, secrets, settings, clients, destinations, discord] = await Promise.allSettled([
    deps.health(), deps.secrets(), deps.call("settings"), deps.call("clients"), deps.call("destinations"), deps.discord(),
  ]);
  if (health.status === "fulfilled") add("health", health.value.state === "ok" ? "ok" : health.value.state === "failing" ? "fail" : "warn", `Public health is ${health.value.state}; inspect channel checks and delivery failures.`);
  else add("health", "fail", "Check COMMS_URL and connectivity, then inspect server status.");
  if (secrets.status === "fulfilled") {
    const channels = channelSecrets(secrets.value);
    add("secrets.email", channels.email.transport ? "ok" : "fail", channels.email.transport ? `Email uses ${channels.email.transport}.` : "Configure a complete REST pair (CF_ACCOUNT_ID, CF_EMAIL_TOKEN) or relay pair (COMMS_MAIL_RELAY_URL, COMMS_MAIL_RELAY_TOKEN).");
    add("secrets.poke", channels.poke ? "ok" : "warn", channels.poke ? "POKE_API_KEY is configured." : "Set POKE_API_KEY to enable Poke.");
    add("secrets.ntfy", channels.ntfy ? "ok" : "warn", channels.ntfy ? "NTFY_TOPIC is configured." : "Set a private NTFY_TOPIC and subscribe the phone.");
    const missing = DISCORD_SECRETS.filter(name => !secrets.value.includes(name));
    add("secrets.discord", missing.length ? "warn" : "ok", missing.length ? `Set missing secrets: ${missing.join(", ")}; use bedrock secrets set comms <NAME> --restart.` : "All four Discord secret names are configured.");
  } else for (const channel of ["email", "poke", "ntfy", "discord"]) add(`secrets.${channel}`, "unknown", "Allow the comms-scoped credential to list secret names on the daemon.");
  if (discord.status === "fulfilled") {
    const appChecks: Check[] = discord.value.checks;
    const status = appChecks.some(check => check.status === "fail") ? "fail" : appChecks.some(check => check.status === "warn") ? "warn" : appChecks.some(check => check.status === "unknown") ? "unknown" : "ok";
    add("discord.app", status, status === "ok" ? "Discord application checks passed." : appChecks.filter(check => check.status !== "ok").map(check => `${check.name}: ${check.hint}`).join("; "));
    const endpoint = discord.value.interactionsEndpoint;
    add("discord.interactions_endpoint", endpoint.current === endpoint.expected ? "ok" : "warn", endpoint.current === endpoint.expected ? "Interactions endpoint matches." : "Run bun run admin discord setup --apply after deploying.");
  } else {
    add("discord.app", "unknown", "Restore access to bun run admin discord setup --check and retry.");
    add("discord.interactions_endpoint", "unknown", "Run bun run admin discord setup --check; after deploying, run bun run admin discord setup --apply.");
  }
  if (!deps.workerUrl) add("worker", "unknown", "Set COMMS_MAIL_RELAY_URL in this shell to probe the Worker.");
  else try {
    const url = new URL("/send", deps.workerUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error();
    const response = await deps.fetch(url.toString(), { method: "GET", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000) });
    add("worker", response.status === 404 ? "ok" : "warn", `Unauthenticated GET /send returned ${response.status}; expected 404.`);
  } catch { add("worker", "fail", "Check COMMS_MAIL_RELAY_URL and Worker deployment/connectivity; this check sends no message."); }
  if (clients.status === "fulfilled") {
    try {
      const routes = await deps.cf.syncRoutes(clients.value);
      add("cloudflare.routes", routes.inSync ? "ok" : "warn", routes.inSync ? "Literal routes match active clients and their sender addresses." : "Run bun run admin cloudflare sync-routes --check; apply the plan when authorized.");
      add("cloudflare.support_subaddress", routes.support_subaddress ? "ok" : "fail", routes.support_subaddress ? "Plus-addressing is enabled." : "Run bun run admin cloudflare sync-routes --apply when authorized to enable plus-addressing.");
    } catch { for (const name of ["cloudflare.routes", "cloudflare.support_subaddress"]) add(name, "unknown", "Set CLOUDFLARE_API_TOKEN or authenticate current Wrangler; check zone permissions and COMMS_CF_ZONE_ID."); }
  } else for (const name of ["cloudflare.routes", "cloudflare.support_subaddress"]) add(name, "unknown", "Restore access to the owner clients query and retry.");
  if (destinations.status === "fulfilled") {
    let addresses: Awaited<ReturnType<typeof deps.cf.addresses>> | undefined;
    try { addresses = await deps.cf.addresses(); } catch { /* Keep other diagnostics available. */ }
    for (const destination of destinations.value) {
      if (!destination.email) continue;
      const verified = addresses?.some(address => address.email.toLowerCase() === destination.email.toLowerCase() && !!address.verified);
      const same = verified === !!destination.emailVerifiedInCf;
      add(`destination.${destination.id}.email`, addresses === undefined ? "unknown" : verified && same ? "ok" : "warn",
        addresses === undefined ? "Allow Cloudflare destination-address reads; set COMMS_CF_ACCOUNT_ID if zone lookup is unavailable." : verified
          ? same ? "Cloudflare verifies this exact address and the local flag agrees." : `Run bun run admin destination verify ${destination.id} --check-cloudflare to update the local flag.`
          : `Verify the exact address in Cloudflare, then run destination verify ${destination.id} --check-cloudflare.${same ? "" : ` Clear the stale local flag with destination verified ${destination.id} off.`}`);
    }
    const disconnected = destinations.value.filter((destination: any) => destination.links?.some((link: any) => link.channel === "discord" && link.status === "disconnected"));
    add("discord.links", disconnected.length ? "warn" : "ok", disconnected.length
      ? `${disconnected.length} disconnected Discord links. Re-invite: ${disconnected.map((destination: any) => `bun run admin destination invite ${destination.id} --channels discord`).join("; ")}`
      : "No disconnected Discord links.");
    add("ntfy.destinations", destinations.value.some((destination: any) => destination.ntfy) ? "ok" : "warn", "Enable ntfy on a destination (destination set me --ntfy on), and subscribe with ntfy subscription --output <private-file>.");
  } else {
    add("destinations", "unknown", "Restore access to the owner destinations query to check email verification and ntfy routing.");
    add("discord.links", "unknown", "Restore access to the owner destinations query to check disconnected Discord links.");
  }
  add("inbound.token", settings.status === "rejected" ? "unknown" : settings.value.inboundTokenConfigured ? "ok" : "fail", "Configure the dedicated inbound token with inbound-token --wrangler when authorized; the local flag cannot prove the Worker's secret matches.");
  return { healthy: !checks.some(check => check.status === "fail"), checks };
}
