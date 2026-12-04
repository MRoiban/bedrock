import type { PebbleConfig, User } from "../../config";
import { tokenProfiles } from "../../config/token-permissions";
import { authPage, escapeHtml, noticePage } from "../../auth/http";
import { matchRedirect, redirectSource } from "./clients";
import { grantScope, type Client, type GrantInfo } from "./grants";

const PARAMS = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope", "resource"] as const;
export interface AuthorizationRequest { client: Client; redirectUri: string; state: string | null; challenge: string; scope: string; resource: string }
/** A refusal that must not redirect (the redirect target is unproven), or a validated redirect target with an error. */
export type AuthorizationFailure = { page: Response } | { redirect: string };

export const errorPage = (heading: string, hint: string) => noticePage(400, heading, escapeHtml(hint));

export function redirectWith(redirectUri: string, params: Record<string, string | null>) {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) if (value !== null) url.searchParams.set(key, value);
  return url.toString();
}

/** Validates in RFC 6749 §4.1.2.1 order: until client and redirect are proven, nothing redirects (no open redirect). */
export function parseAuthorization(params: URLSearchParams, client: Client | null, pebble: PebbleConfig, origin: string): AuthorizationRequest | AuthorizationFailure {
  if (PARAMS.some(name => params.getAll(name).length > 1)) return { page: errorPage("Invalid sign-in request", "A parameter was repeated. Start again from the app.") };
  if (!client) return { page: errorPage("Unknown app", "This app is not registered with this pebble. Reconnect it from the app.") };
  const redirectUri = params.get("redirect_uri") ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : "");
  if (!matchRedirect(client.redirectUris, redirectUri)) return { page: errorPage("Invalid redirect", "The app asked to return to an address it did not register. Reconnect it from the app.") };
  const state = params.get("state");
  const fail = (error: string, description: string) => ({ redirect: redirectWith(redirectUri, { error, error_description: description, state, iss: origin }) });
  if (params.get("response_type") !== "code") return fail("unsupported_response_type", "Only response_type=code is supported.");
  const challenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return fail("invalid_request", "PKCE with code_challenge_method=S256 is required.");
  const resource = params.get("resource") ?? `${origin}/`;
  let target: URL | null = null;
  try { target = new URL(resource); } catch { /* reported below */ }
  if (!target || target.origin !== origin || target.hash) return fail("invalid_target", `resource must be a URL on ${origin}.`);
  const scope = grantScope(pebble, params.get("scope"));
  if (typeof scope !== "string") return fail(scope.error, scope.description);
  return { client, redirectUri, state, challenge, scope, resource: target.href };
}

function describeScope(pebble: PebbleConfig, scope: string) {
  if (!scope) return `<p>It will be able to do <strong>everything you can do</strong> in ${escapeHtml(pebble.name)}.</p>`;
  const profiles = tokenProfiles(pebble);
  const items = scope.split(" ").map(name => `<li><strong>${escapeHtml(name)}</strong>: ${(profiles[name] ?? []).map(entry => `<code>${escapeHtml(entry)}</code>`).join(" ")}</li>`).join("");
  return `<p>It will be able to use:</p><ul>${items}</ul>`;
}
const where = (redirectUri: string) => { const url = new URL(redirectUri); return url.host || url.protocol; };

export function consentPage(pebble: PebbleConfig, user: User, request: AuthorizationRequest) {
  const fields = { response_type: "code", client_id: request.client.id, redirect_uri: request.redirectUri, state: request.state, code_challenge: request.challenge, code_challenge_method: "S256", scope: request.scope, resource: request.resource };
  const hidden = Object.entries(fields).filter(([, value]) => value !== null).map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value!)}">`).join("");
  return authPage({
    title: "Allow access", heading: `Allow ${escapeHtml(request.client.name)} to use ${escapeHtml(pebble.name)}?`,
    // Chromium applies form-action to the redirect that follows the POST.
    formAction: [redirectSource(request.redirectUri)],
    body: `<p class="host">Returns to ${escapeHtml(where(request.redirectUri))}</p><p>It will act as <strong>${escapeHtml(user.email ?? user.id)}</strong>. The app chose its own name; continue only if you started this from ${escapeHtml(where(request.redirectUri))}.</p>${describeScope(pebble, request.scope)}<form method="post" action="/_bedrock/oauth/authorize">${hidden}<button class="primary" name="decision" value="allow">Allow</button><button class="link" name="decision" value="deny">Deny</button></form><p class="note">Review or revoke access later under <a href="/_bedrock/oauth/grants">connected apps</a>.</p>`,
  });
}

const date = (time: number | null) => time === null ? "never" : new Date(time).toISOString().slice(0, 10);
export function grantsPage(pebble: PebbleConfig, user: User, grants: GrantInfo[]) {
  const rows = grants.map(grant => `<li><p><strong>${escapeHtml(grant.client)}</strong> · ${escapeHtml(grant.redirect ? where(grant.redirect) : "")}<br>${grant.scope ? `Scopes ${escapeHtml(grant.scope)}` : "Full access"} · allowed ${date(grant.createdAt)} · last used ${date(grant.lastUsedAt)}</p><form method="post" action="/_bedrock/oauth/grants"><input type="hidden" name="id" value="${escapeHtml(grant.id)}"><button class="link">Revoke</button></form></li>`).join("");
  return authPage({
    title: "Connected apps", heading: `Apps connected to ${escapeHtml(pebble.name)}`,
    body: `<p>Signed in as <strong>${escapeHtml(user.email ?? user.id)}</strong>.</p>${rows ? `<ul>${rows}</ul>` : "<p>No app has access.</p>"}`,
  });
}
