import { resolve } from "node:path";
import { AdminError, fail, invalid } from "./admin-errors";

export type Env = Record<string, string | undefined>;
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type Capture = (command: string[], options: { cwd?: string }) => Promise<{ code: number; stdout: string }>;
export const workerDirectory = resolve(import.meta.dir, "../worker");
const PREFIX = "comms client: ";
const cfHint = "Set CLOUDFLARE_API_TOKEN with Email Routing read/write access, or install current worker/ dependencies and run wrangler login. Check COMMS_CF_ZONE_ID and COMMS_CF_ACCOUNT_ID.";
export const capture: Capture = async (command, options) => {
  const child = Bun.spawn(command, { cwd: options.cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const timer = setTimeout(() => child.kill(), 30_000);
  try {
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return { code, stdout };
  } finally { clearTimeout(timer); }
};
export interface RoutingClient { name: string; senderLocalPart?: string; revokedAt?: number | null }
interface Rule { id?: string; tag?: string; name?: string; enabled?: boolean; matchers?: { type: string; field?: string; value?: string }[]; actions?: { type: string; value?: string[] }[] }
interface RoutePlan { domain: string; worker: string; applied: boolean; inSync: boolean; missing: string[]; repair: { id: string; address: string }[]; stale: { id: string; address: string }[]; conflicts: string[]; support_subaddress: boolean; hint: string; before?: unknown }
export function cloudflare(env: Env, fetcher: Fetch, captureProcess: Capture) {
  const zone = env.COMMS_CF_ZONE_ID ?? "", domain = (env.COMMS_MAIL_DOMAIN ?? "").toLowerCase();
  // Checked on first use, so commands and doctor checks that never reach Cloudflare still work.
  const configured = () => { if (!/^[a-f0-9]{32}$/.test(zone) || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(domain) || !domain.includes(".")) invalid("Set COMMS_CF_ZONE_ID to your Cloudflare zone id and COMMS_MAIL_DOMAIN to the sending domain."); };
  const base = `/zones/${zone}/email/routing`;
  let auth: Promise<string> | undefined;
  const token = () => auth ??= (async () => {
    if (env.CLOUDFLARE_API_TOKEN) return env.CLOUDFLARE_API_TOKEN;
    try {
      const result = await captureProcess(["bunx", "wrangler", "auth", "token", "--json"], { cwd: workerDirectory });
      const credentials = JSON.parse(result.stdout);
      if (result.code === 0 && ["api_token", "oauth"].includes(credentials.type) && typeof credentials.token === "string" && credentials.token) return credentials.token;
    } catch { /* Captured output may contain credentials; never echo it. */ }
    return fail("CLOUDFLARE_AUTH", "Could not obtain a Cloudflare bearer token.", cfHint);
  })();
  async function api(path: string, method = "GET", body?: unknown): Promise<any> {
    configured();
    const bearer = await token();
    try {
      const response = await fetcher(`https://api.cloudflare.com/client/v4${path}`, { method,
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000) });
      const result = await response.json() as any;
      if (!response.ok || result?.success !== true) throw new Error();
      return result;
    } catch { throw new AdminError("CLOUDFLARE_FAILED", "The Cloudflare request failed or returned an invalid response.", `${cfHint} Re-run cloudflare sync-routes --check after a failed apply; writes may have committed.`); }
  }
  async function list<T>(path: string): Promise<T[]> {
    const rows: T[] = [];
    for (let page = 1; page <= 1000; page++) {
      const data = await api(`${path}?page=${page}&per_page=50`);
      if (!Array.isArray(data.result)) fail("CLOUDFLARE_FAILED", "Cloudflare returned an invalid list.", cfHint);
      rows.push(...data.result);
      if (data.result_info?.total_pages !== undefined ? page >= data.result_info.total_pages : data.result.length < 50) return rows;
    }
    return fail("CLOUDFLARE_FAILED", "Cloudflare pagination exceeded the safety limit.", "Inspect the routing rules in the Cloudflare dashboard before retrying.");
  }
  async function syncRoutes(clients: RoutingClient[], apply = false): Promise<RoutePlan> {
    const desired = new Set([`comms@${domain}`]);
    for (const client of clients.filter(client => !client.revokedAt)) {
      for (const local of [client.name, client.senderLocalPart ?? client.name]) {
        if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(local)) fail("BAD_RESPONSE", "A client has an invalid sender local part.", "Check the clients query before reconciling routes.");
        desired.add(`${local}@${domain}`);
      }
    }
    const [rules, routing] = await Promise.all([list<Rule>(`${base}/rules`), api(base).then(data => data.result)]);
    if (!routing || typeof routing.support_subaddress !== "boolean") fail("CLOUDFLARE_FAILED", "Cloudflare did not return subaddress settings.", cfHint);
    const address = (rule: Rule) => rule.matchers?.length === 1 && rule.matchers[0]?.type === "literal" && rule.matchers[0].field === "to" ? rule.matchers[0].value?.toLowerCase() : undefined;
    const correct = (rule: Rule) => rule.enabled === true && rule.actions?.length === 1 && rule.actions[0]?.type === "worker" && rule.actions[0].value?.length === 1 && rule.actions[0].value[0] === "comms-inbound";
    const owned = (rule: Rule) => rule.name?.startsWith(PREFIX) === true;
    const missing: string[] = [], repair: { id: string; address: string }[] = [], conflicts: string[] = [];
    for (const email of [...desired].sort()) {
      const matches = rules.filter(rule => address(rule) === email);
      if (matches.some(rule => !owned(rule) && !correct(rule))) { conflicts.push(email); continue; }
      const broken = matches.filter(rule => owned(rule) && !correct(rule));
      for (const rule of broken) repair.push({ id: ruleId(rule), address: email });
      if (!broken.length && !matches.some(correct)) missing.push(email);
    }
    // Delete only our literal rules on this configured domain. Never adopt/delete others' rules.
    const stale = rules.filter(rule => owned(rule) && address(rule)?.endsWith(`@${domain}`) && !desired.has(address(rule)!))
      .map(rule => ({ id: ruleId(rule), address: address(rule)! }));
    const before = { missing, repair, stale, conflicts, support_subaddress: routing.support_subaddress as boolean };
    const inSync = !missing.length && !repair.length && !stale.length && !conflicts.length && routing.support_subaddress === true;
    if (apply && conflicts.length) fail("ROUTING_CONFLICT", "An unmanaged rule conflicts with a comms address.", "Inspect the conflicts with cloudflare sync-routes --check; resolve those rules manually before applying.");
    const payload = (email: string) => ({ name: `${PREFIX}${email.slice(0, email.indexOf("@"))}`, enabled: true,
      matchers: [{ type: "literal", field: "to", value: email }], actions: [{ type: "worker", value: ["comms-inbound"] }] });
    if (apply) {
      if (!routing.support_subaddress) await api(base, "PATCH", { support_subaddress: true });
      for (const email of missing) await api(`${base}/rules`, "POST", payload(email));
      for (const rule of repair) await api(`${base}/rules/${encodeURIComponent(rule.id)}`, "PUT", payload(rule.address));
      for (const rule of stale) await api(`${base}/rules/${encodeURIComponent(rule.id)}`, "DELETE");
      // Confirm the actual remote state; successful write responses alone are insufficient.
      const after = await syncRoutes(clients);
      return { ...after, applied: true, before };
    }
    return { domain, worker: "comms-inbound", applied: false, inSync, ...before,
      hint: inSync ? "Routes and plus-addressing are configured." : "Run bun run admin cloudflare sync-routes --apply when authorized." };
  }
  async function addresses(): Promise<{ email: string; verified?: string | null }[]> {
    let account = env.COMMS_CF_ACCOUNT_ID || env.CF_ACCOUNT_ID;
    if (!account) account = (await api(`/zones/${zone}`)).result?.account?.id;
    if (!account || !/^[a-f0-9]{32}$/.test(account)) fail("CLOUDFLARE_FAILED", "Could not determine the Email Routing account.", "Set COMMS_CF_ACCOUNT_ID to the zone's Cloudflare account id.");
    return list(`/accounts/${account}/email/routing/addresses`);
  }
  return { syncRoutes, addresses };
}
function ruleId(rule: Rule) {
  const id = rule.id || rule.tag;
  if (!id) return fail("CLOUDFLARE_FAILED", "A comms routing rule has no identifier.", "Inspect the rule in the Cloudflare dashboard before applying.");
  return id;
}
