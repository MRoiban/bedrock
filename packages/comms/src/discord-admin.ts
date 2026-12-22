import { eq } from "bedrock";
import type { DetachedContext, FunctionContext } from "bedrock";
import type { DispatcherDeps } from "./dispatcher";
import { DISCORD_SECRETS, discordBot, discordConfigured, discordInteractionsUrl, discordRedirectUri } from "./discord-api";
import type { Env } from "./env";
import { CommsError, ok } from "./errors";
import { INBOUND_TOKEN_SETTING } from "./inbound";
import { clients } from "./schema";
import type { CommsServices } from "./services";
import { readSetting } from "./settings";

interface Check { name: string; status: "ok" | "warn" | "fail" | "unknown"; hint: string }
export interface DiscordCheck {
  configured: boolean;
  missingSecrets?: string[];
  app: { id: string; name: string } | null;
  interactionsEndpoint: { current: string | null; expected: string };
  checks: Check[];
  healthy: boolean;
}
const ownerHint = "Use bun run admin discord setup with the owner's admin login.";
function requireOwner(ctx: FunctionContext) {
  if (!ctx.user || ctx.token && (ctx.db.select({ id: clients.id }).from(clients).where(eq(clients.tokenId, ctx.token.id)).get()
    || readSetting(ctx.db, INBOUND_TOKEN_SETTING, null) === ctx.token.id))
    throw new CommsError("FORBIDDEN", "Discord administration requires the owner.", ownerHint, 403);
}
const secretHint = (name: string) => `Update ${name} with bedrock secrets set comms ${name} --restart.`;
async function appRequest(deps: DispatcherDeps, env: Env, init?: RequestInit) {
  try { return await discordBot(deps.fetch, env, "/applications/@me", init); }
  catch { throw new CommsError("DISCORD_UNAVAILABLE", "Could not reach Discord.", "Check connectivity and retry bun run admin discord setup --check.", 502); }
}
async function json(response: Response): Promise<any> {
  try { return await response.json(); }
  catch { throw new CommsError("DISCORD_BAD_RESPONSE", "Discord returned an invalid application response.", "Retry bun run admin discord setup --check; inspect Discord service status if it persists.", 502); }
}
export async function checkDiscord(deps: DispatcherDeps, env = deps.env()): Promise<DiscordCheck> {
  const checks: Check[] = [];
  const add = (name: string, status: Check["status"], hint: string) => checks.push({ name, status, hint });
  const expected = discordInteractionsUrl(env);
  const base = { app: null, interactionsEndpoint: { current: null, expected } };
  if (!discordConfigured(env)) {
    const missingSecrets = DISCORD_SECRETS.filter(name => !env[name]);
    for (const name of missingSecrets) add(name, "fail", `bedrock secrets set comms ${name} --restart`);
    return { ...base, configured: false, missingSecrets, checks, healthy: false };
  }
  const response = await appRequest(deps, env);
  if (response.status === 401) {
    add("bot_token", "fail", secretHint("DISCORD_BOT_TOKEN"));
    for (const name of ["client_id", "verify_key", "redirect_uri", "user_install", "interactions_endpoint"])
      add(name, "unknown", "Fix DISCORD_BOT_TOKEN, then repeat the check.");
    return { ...base, configured: true, checks, healthy: false };
  }
  if (!response.ok) throw new CommsError("DISCORD_API_ERROR", `Discord application check failed (HTTP ${response.status}).`, "Check Discord availability and the bot credentials, then retry.", 502);
  const app = await json(response);
  if (!app || typeof app.id !== "string" || typeof app.name !== "string")
    throw new CommsError("DISCORD_BAD_RESPONSE", "Discord returned incomplete application metadata.", "Retry bun run admin discord setup --check.", 502);
  add("bot_token", "ok", "Discord accepted the bot token.");
  add("client_id", app.id === env.DISCORD_CLIENT_ID ? "ok" : "fail", app.id === env.DISCORD_CLIENT_ID ? "Application id matches." : secretHint("DISCORD_CLIENT_ID"));
  const keyMatches = typeof app.verify_key === "string" && app.verify_key.toLowerCase() === env.DISCORD_PUBLIC_KEY!.toLowerCase();
  add("verify_key", keyMatches ? "ok" : "fail", keyMatches ? "Application public key matches." : secretHint("DISCORD_PUBLIC_KEY"));
  const redirect = discordRedirectUri(env), redirectMatches = Array.isArray(app.redirect_uris) && app.redirect_uris.includes(redirect);
  add("redirect_uri", redirectMatches ? "ok" : "fail", redirectMatches ? "OAuth2 redirect URI matches." : `Developer Portal → OAuth2: add ${redirect}.`);
  const install = app.integration_types_config?.["1"];
  const userInstall = !!app.integration_types_config && Object.hasOwn(app.integration_types_config, "1");
  add("user_install", userInstall ? "ok" : "fail", userInstall ? "User Install is enabled." : "Developer Portal → Installation → enable User Install.");
  if (Array.isArray(install?.oauth2_install_params?.scopes) && !install.oauth2_install_params.scopes.includes("applications.commands"))
    add("user_install_scopes", "warn", "Developer Portal → Installation → User Install: add the applications.commands scope.");
  const current = typeof app.interactions_endpoint_url === "string" ? app.interactions_endpoint_url : null;
  add("interactions_endpoint", current === expected ? "ok" : "warn", current === expected ? "Interactions endpoint matches." : "Run bun run admin discord setup --apply after deploying.");
  return { configured: true, app: { id: app.id, name: app.name }, interactionsEndpoint: { current, expected }, checks,
    healthy: !checks.some(check => check.status === "fail") };
}
export async function setupDiscord(deps: DispatcherDeps) {
  const env = deps.env(), check = await checkDiscord(deps, env);
  const failures = check.checks.filter(item => item.name !== "interactions_endpoint" && item.status === "fail");
  if (failures.length) throw new CommsError("DISCORD_NOT_READY", "Discord application configuration is incomplete.", `Fix these checks and retry: ${failures.map(item => `${item.name}: ${item.hint}`).join("; ")}`, 409);
  if (check.interactionsEndpoint.current === check.interactionsEndpoint.expected) return { ...check, applied: false, changed: false };
  const response = await appRequest(deps, env, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ interactions_endpoint_url: check.interactionsEndpoint.expected }) });
  if (!response.ok) {
    // Read only the numeric provider code. Never reflect provider bodies or messages.
    let code: unknown; try { code = (await response.json() as { code?: unknown })?.code; } catch { /* HTTP status is enough. */ }
    if (response.status === 400 || code === 50035)
      throw new CommsError("DISCORD_ENDPOINT_REJECTED", "Discord rejected the interactions endpoint.", `Deploy first, make sure ${check.interactionsEndpoint.expected} is reachable and DISCORD_PUBLIC_KEY matches the app's public key.`, 502);
    throw new CommsError("DISCORD_API_ERROR", `Discord setup failed (HTTP ${response.status}).`, "Check Discord availability and the bot credentials, then rerun bun run admin discord setup --check before applying.", 502);
  }
  return { ...await checkDiscord(deps, env), applied: true, changed: true };
}

/** Registered through detachedRoutes: no slot remains held while Discord validates its signed PING. */
export function discordAdminRoutes(deps: DispatcherDeps) {
  return {
    "GET /api/v1/admin/discord": async (_request: Request, _server: unknown, ctx: DetachedContext<CommsServices>) => {
      await ctx.read(requireOwner);
      return ok(await checkDiscord(deps));
    },
    "POST /api/v1/admin/discord/setup": async (_request: Request, _server: unknown, ctx: DetachedContext<CommsServices>) => {
      await ctx.read(requireOwner);
      return ok(await setupDiscord(deps));
    },
  };
}
