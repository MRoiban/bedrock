import type { Database } from "bun:sqlite";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { PebbleConfig, User } from "../../config";
import { oauthScopes } from "../../config/token-permissions";
import { checkAccess } from "../access";
import { oauthError, type AuthMethod, type OAuthError, type Registration } from "./clients";

// Everything here runs inside one write slot, so each read-then-write is atomic:
// a code or refresh token can be consumed exactly once.
export const ACCESS_TTL = 3_600_000;
export const REFRESH_TTL = 90 * 86_400_000;
export const CODE_TTL = 5 * 60_000;
const DAY = 86_400_000;
export const MAX_CLIENTS = 1000;
/** Registrations that have not yet completed a sign-in; bounded separately so a flood cannot crowd out working apps. */
export const MAX_PENDING_CLIENTS = 200;
// A refresh token names its grant, so any earlier generation of it is recognized as reuse (OAuth 2.1 §4.3.1).
const REFRESH = /^brkr_([0-9a-f-]{36})_[A-Za-z0-9_-]{43}$/;

export const sha256 = (raw: string) => new Bun.CryptoHasher("sha256").update(raw).digest("hex");
const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export interface Client { id: string; name: string; redirectUris: string[]; authMethod: AuthMethod; secretHash: string | null }
export interface TokenSet { access_token: string; token_type: "Bearer"; expires_in: number; refresh_token: string; scope?: string }
interface ClientRow { id: string; secret_hash: string | null; name: string; redirect_uris: string; auth_method: AuthMethod }
interface CodeRow { client_id: string; user_json: string; redirect_uri: string; challenge: string; scope: string; resource: string; expires_at: number; used_at: number | null; grant_id: string | null }
interface GrantRow { id: string; client_id: string; user_id: string; token_id: string; refresh_hash: string; scope: string; resource: string; refresh_expires_at: number }
// Clients ask for OIDC scopes out of habit; this provider is not OIDC, so they are dropped rather than refused.
const OIDC_SCOPES = new Set(["openid", "profile", "email", "offline_access"]);

/** OAuth scopes are the pebble's token profiles; "" means the `*` grant of `tokens.oauth: true`. */
export function grantScope(pebble: PebbleConfig, requested: string | null): string | OAuthError {
  const offered = oauthScopes(pebble) ?? [];
  if (!offered.length) return "";
  const asked = (requested ?? "").split(" ").filter(scope => scope && !OIDC_SCOPES.has(scope));
  if (!asked.length) return offered.join(" ");
  // A request for something unknown is a client mistake; never answer it with more than was asked.
  const chosen = offered.filter(scope => asked.includes(scope));
  return chosen.length ? chosen.join(" ") : oauthError("invalid_scope", `Request one or more of: ${offered.join(", ")}.`);
}
export const scopePermissions = (scope: string) => scope ? scope.split(" ").map(name => `profile:${name}`) : ["*"];

export function registerClient(sqlite: Database, registration: Registration, now = Date.now()): { id: string; secret: string | null } | OAuthError {
  const expired = sqlite.query<{ id: string }, [number]>("SELECT id FROM _bedrock_oauth_grants WHERE refresh_expires_at<=? LIMIT 100").all(now);
  for (const grant of expired) revokeGrant(sqlite, grant.id, now);
  // Registration is anonymous: forget apps that never completed a sign-in or have had no grant for a refresh lifetime.
  sqlite.query("DELETE FROM _bedrock_oauth_clients WHERE used_at IS NULL AND created_at < ?").run(now - DAY);
  sqlite.query("DELETE FROM _bedrock_oauth_clients WHERE used_at < ? AND id NOT IN (SELECT client_id FROM _bedrock_oauth_grants)").run(now - REFRESH_TTL);
  const { total, pending } = sqlite.query<{ total: number; pending: number }, []>("SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE used_at IS NULL) AS pending FROM _bedrock_oauth_clients").get()!;
  if (total >= MAX_CLIENTS || pending >= MAX_PENDING_CLIENTS) return oauthError("temporarily_unavailable", "Too many apps are registered with this pebble. Try again tomorrow.", 429);
  const id = crypto.randomUUID();
  const secret = registration.authMethod === "none" ? null : `brks_${random()}`;
  sqlite.query("INSERT INTO _bedrock_oauth_clients (id, secret_hash, name, redirect_uris, auth_method, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, secret && sha256(secret), registration.name, JSON.stringify(registration.redirectUris), registration.authMethod, now);
  return { id, secret };
}

export function getClient(sqlite: Database, id: string): Client | null {
  const row = sqlite.query<ClientRow, [string]>("SELECT * FROM _bedrock_oauth_clients WHERE id = ?").get(id);
  return row && { id: row.id, name: row.name, redirectUris: JSON.parse(row.redirect_uris), authMethod: row.auth_method, secretHash: row.secret_hash };
}

/** Confidential clients must prove their secret; public clients rely on PKCE alone. */
export function authenticateClient(sqlite: Database, credentials: { id: string; secret: string | null }): Client | OAuthError {
  const client = getClient(sqlite, credentials.id);
  if (!client) return oauthError("invalid_client", "Unknown client. Register the app again.", 401);
  if (client.secretHash && (!credentials.secret || !sameHash(sha256(credentials.secret), client.secretHash)))
    return oauthError("invalid_client", "Client authentication failed.", 401);
  return client;
}

export interface CodeRequest { clientId: string; user: User; redirectUri: string; challenge: string; scope: string; resource: string }
export function issueCode(sqlite: Database, request: CodeRequest, now = Date.now()) {
  sqlite.query("DELETE FROM _bedrock_oauth_codes WHERE expires_at < ?").run(now - 3_600_000);
  const code = random();
  sqlite.query("INSERT INTO _bedrock_oauth_codes (hash, client_id, user_json, redirect_uri, challenge, scope, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(sha256(code), request.clientId, JSON.stringify(request.user), request.redirectUri, request.challenge, request.scope, request.resource, now + CODE_TTL);
  sqlite.query("UPDATE _bedrock_oauth_clients SET used_at = ? WHERE id = ?").run(now, request.clientId);
  return code;
}

function revokeGrant(sqlite: Database, grantId: string | null, now: number) {
  if (!grantId) return;
  const grant = sqlite.query<{ token_id: string }, [string]>("SELECT token_id FROM _bedrock_oauth_grants WHERE id = ?").get(grantId);
  if (!grant) return;
  sqlite.query("UPDATE _bedrock_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?").run(now, grant.token_id);
  sqlite.query("DELETE FROM _bedrock_oauth_grants WHERE id = ?").run(grantId);
}

const challengeOf = (verifier: string) => new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");

export interface CodeExchange { client: Client; code: string; verifier: string; redirectUri: string | null; resource: string | null }
export function exchangeCode(sqlite: Database, input: CodeExchange, now = Date.now()): TokenSet | OAuthError {
  const hash = sha256(input.code);
  const row = sqlite.query<CodeRow, [string]>("SELECT * FROM _bedrock_oauth_codes WHERE hash = ?").get(hash);
  const invalid = oauthError("invalid_grant", "The authorization code is invalid, expired or already used.");
  // Only the client the code was issued to may consume it or trigger its replay defence.
  if (!row || row.client_id !== input.client.id) return invalid;
  if (row.used_at !== null) {
    // A replayed code means it leaked: withdraw what it already bought (RFC 6749 §4.1.2).
    revokeGrant(sqlite, row.grant_id, now);
    return invalid;
  }
  // Consume before any other check, so a wrong verifier cannot be retried against the same code.
  sqlite.query("UPDATE _bedrock_oauth_codes SET used_at = ? WHERE hash = ?").run(now, hash);
  if (row.expires_at <= now) return invalid;
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(input.verifier) || !sameHash(challengeOf(input.verifier), row.challenge))
    return oauthError("invalid_grant", "PKCE verification failed.");
  if (input.redirectUri !== null && input.redirectUri !== row.redirect_uri) return oauthError("invalid_grant", "redirect_uri differs from the authorization request.");
  if (input.resource !== null && input.resource !== row.resource) return oauthError("invalid_target", "resource differs from the authorization request.");
  const user = JSON.parse(row.user_json) as User;
  const tokenId = crypto.randomUUID(), grantId = crypto.randomUUID();
  const access = `brk_${random()}`, refresh = `brkr_${grantId}_${random()}`;
  sqlite.query("INSERT INTO _bedrock_tokens (id, hash, user_id, user_json, name, permissions, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(tokenId, sha256(access), user.id, row.user_json, input.client.name, JSON.stringify(scopePermissions(row.scope)), now, now + ACCESS_TTL);
  sqlite.query("INSERT INTO _bedrock_oauth_grants (id, client_id, user_id, token_id, refresh_hash, redirect_uri, scope, resource, created_at, refresh_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(grantId, input.client.id, user.id, tokenId, sha256(refresh), row.redirect_uri, row.scope, row.resource, now, now + REFRESH_TTL);
  sqlite.query("UPDATE _bedrock_oauth_codes SET grant_id = ? WHERE hash = ?").run(grantId, hash);
  return tokenSet(access, refresh, row.scope);
}

const tokenSet = (access: string, refresh: string, scope: string): TokenSet =>
  ({ access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL / 1000, refresh_token: refresh, ...(scope ? { scope } : {}) });

/** Rotates both tokens. Presenting any earlier refresh token of the grant revokes it (OAuth 2.1 §4.3.1). */
export function refreshGrant(sqlite: Database, pebble: PebbleConfig, client: Client, refreshToken: string, resource: string | null, now = Date.now()): TokenSet | OAuthError {
  const invalid = oauthError("invalid_grant", "The refresh token is invalid, expired or revoked.");
  const grantId = REFRESH.exec(refreshToken)?.[1];
  const grant = grantId ? sqlite.query<GrantRow, [string]>("SELECT * FROM _bedrock_oauth_grants WHERE id = ?").get(grantId) : null;
  if (!grant || grant.client_id !== client.id) return invalid;
  const hash = sha256(refreshToken);
  const retry = !sameHash(hash, grant.refresh_hash);
  const previous = retry ? sqlite.query<{ salt: string }, [string, string, number]>(
    "SELECT salt FROM _bedrock_oauth_retry WHERE grant_id=? AND previous_hash=? AND until>?"
  ).get(grant.id, hash, now) : null;
  if (retry && !previous) { revokeGrant(sqlite, grant.id, now); return invalid; }
  if (resource !== null && resource !== grant.resource) return oauthError("invalid_target", "resource differs from the original authorization.");
  const token = sqlite.query<{ user_json: string; revoked_at: number | null }, [string]>("SELECT user_json, revoked_at FROM _bedrock_tokens WHERE id = ?").get(grant.token_id);
  if (!token || token.revoked_at !== null || grant.refresh_expires_at <= now) { revokeGrant(sqlite, grant.id, now); return invalid; }
  // The account may have lost access since it consented; stop minting tokens for it.
  try { checkAccess(pebble, JSON.parse(token.user_json)); }
  catch { revokeGrant(sqlite, grant.id, now); return oauthError("invalid_grant", "This account no longer has access to the pebble."); }
  // Reconstruct only the immediately preceding rotation across restarts without persisting bearer values.
  const salt = previous?.salt ?? random();
  const derive = (kind: string) => createHmac("sha256", refreshToken).update(`bedrock/${kind}/${salt}`).digest("base64url");
  const access = `brk_${derive("access")}`, refresh = `brkr_${grant.id}_${derive("refresh")}`;
  if (previous) {
    if (!sameHash(sha256(refresh), grant.refresh_hash)) { revokeGrant(sqlite, grant.id, now); return invalid; }
    return tokenSet(access, refresh, grant.scope);
  }
  sqlite.query("INSERT OR REPLACE INTO _bedrock_oauth_retry VALUES (?, ?, ?, ?)").run(grant.id, hash, salt, now + 30_000);
  sqlite.query("UPDATE _bedrock_tokens SET hash = ?, expires_at = ? WHERE id = ?").run(sha256(access), now + ACCESS_TTL, grant.token_id);
  sqlite.query("UPDATE _bedrock_oauth_grants SET refresh_hash = ?, refresh_expires_at = ? WHERE id = ?").run(sha256(refresh), now + REFRESH_TTL, grant.id);
  return tokenSet(access, refresh, grant.scope);
}

/** RFC 7009: revokes the whole grant behind a current access or refresh token the client owns; anything else is not an error. */
export function revokeToken(sqlite: Database, client: Client, token: string, now = Date.now()) {
  const hash = sha256(token);
  const grant = sqlite.query<{ id: string; client_id: string }, [string, string]>(`SELECT g.id, g.client_id FROM _bedrock_oauth_grants g
    JOIN _bedrock_tokens t ON t.id = g.token_id WHERE g.refresh_hash = ? OR t.hash = ?`).get(hash, hash);
  if (grant && grant.client_id === client.id) revokeGrant(sqlite, grant.id, now);
}

export interface GrantInfo { id: string; client: string; redirect: string; scope: string; createdAt: number; lastUsedAt: number | null }
export function listGrants(sqlite: Database, userId: string): GrantInfo[] {
  return sqlite.query<{ id: string; client: string; redirect_uri: string; scope: string; created_at: number; last_used_at: number | null }, [string, number]>(`SELECT g.id, c.name AS client, g.redirect_uri, g.scope, g.created_at, t.last_used_at
    FROM _bedrock_oauth_grants g JOIN _bedrock_oauth_clients c ON c.id = g.client_id JOIN _bedrock_tokens t ON t.id = g.token_id
    WHERE g.user_id = ? AND g.refresh_expires_at > ? AND t.revoked_at IS NULL ORDER BY g.created_at DESC, g.id`).all(userId, Date.now())
    .map(row => ({ id: row.id, client: row.client, redirect: row.redirect_uri, scope: row.scope, createdAt: row.created_at, lastUsedAt: row.last_used_at }));
}

export function revokeUserGrant(sqlite: Database, userId: string, grantId: string, now = Date.now()) {
  const grant = sqlite.query<{ id: string }, [string, string]>("SELECT id FROM _bedrock_oauth_grants WHERE id = ? AND user_id = ?").get(grantId, userId);
  revokeGrant(sqlite, grant?.id ?? null, now);
}
