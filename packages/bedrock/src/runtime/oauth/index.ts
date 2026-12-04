import type { Database } from "bun:sqlite";
import type { PebbleConfig, User } from "../../config";
import { oauthScopes } from "../../config/token-permissions";
import { escapeHtml, noticePage, requireOrigin } from "../../auth/http";
import { BedrockError, asBedrockError, errorStatus } from "../../error";
import { checkAccess } from "../access";
import type { createExecutor } from "../functions";
import { AUTH_METHODS, clientCredentials, isOAuthError, oauthError, parseRegistration, type OAuthError } from "./clients";
import { authenticateClient, exchangeCode, getClient, issueCode, listGrants, refreshGrant, registerClient, revokeToken, revokeUserGrant, sha256, type Client, type TokenSet } from "./grants";
import { consentPage, errorPage, grantsPage, parseAuthorization, redirectWith } from "./consent";

export { oauthMigration } from "./schema";
type Execute = ReturnType<typeof createExecutor>;

import { OAUTH_PATHS } from "./paths";
export { OAUTH_PATHS };
const BODY_LIMIT = 16 * 1024;
const REFRESH_GRACE = 30_000;
const REGISTRATIONS_PER_WINDOW = 20, REGISTRATION_WINDOW = 10 * 60_000;
// Machine endpoints carry no ambient credentials (the daemon strips cookies), so any origin may call them;
// browser-based MCP clients need this to discover and register.
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version", "access-control-max-age": "86400" };
const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };

/** The public origin the daemon proxied for; the child itself listens on loopback. */
export function requestOrigin(request: Request) {
  const url = new URL(request.url);
  return `${request.headers.get("x-forwarded-proto") ?? url.protocol.slice(0, -1)}://${request.headers.get("x-forwarded-host") ?? url.host}`;
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers: { ...CORS, ...NO_STORE, ...headers } });
function failure(error: OAuthError, basic = false) {
  const status = error.status ?? 400;
  return json({ error: error.error, error_description: error.description }, status, status === 401 && basic ? { "www-authenticate": 'Basic realm="bedrock"' } : {});
}
const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location, "cache-control": "no-store" } });

async function readBody(request: Request) {
  if (Number(request.headers.get("content-length") ?? 0) > BODY_LIMIT || !request.body) return Number(request.headers.get("content-length") ?? 0) > BODY_LIMIT ? null : "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.byteLength;
    if (size > BODY_LIMIT) return null;
    chunks.push(chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
async function readForm(request: Request): Promise<URLSearchParams | OAuthError> {
  if (!/^application\/x-www-form-urlencoded\b/i.test(request.headers.get("content-type") ?? "")) return oauthError("invalid_request", "Send application/x-www-form-urlencoded.");
  const text = await readBody(request);
  if (text === null) return oauthError("invalid_request", "Request body is too large.", 413);
  const form = new URLSearchParams(text);
  if ([...new Set(form.keys())].some(key => form.getAll(key).length > 1)) return oauthError("invalid_request", "A parameter was repeated.");
  return form;
}
function normalizeResource(value: string | null): string | null | OAuthError {
  if (value === null) return null;
  try { return new URL(value).href; } catch { return oauthError("invalid_target", "resource is not a URL."); }
}

export function oauthRoutes(pebble: PebbleConfig, execute: Execute): Record<string, any> {
  const scopes = oauthScopes(pebble);
  if (!scopes) return {};
  const slot = <T>(kind: "query" | "mutation", request: Request, fn: (sqlite: Database) => T) =>
    execute(kind, "oauth", null, request, { user: null }, ctx => {
      const value = fn(ctx.db.$client);
      // Raw SQL bypasses read-set tracking; live ctx.tokens.list() subscriptions must still see grants come and go.
      if (kind === "mutation") ctx.invalidate(["_bedrock_tokens"]);
      return value;
    }, undefined, { label: new URL(request.url).pathname }).then(result => result.value as T);
  const scopeField = scopes.length ? { scopes_supported: scopes } : {};

  // Approval needs a person: a signed daemon identity, never a bearer token.
  async function signedUser(request: Request): Promise<User> {
    const { user, token } = await execute.identify(request);
    if (token) throw new BedrockError("FORBIDDEN", "Tokens cannot approve or manage app access.", "Open this page in a browser signed in to Bedrock.");
    if (!user) throw new BedrockError("UNAUTHENTICATED", "Sign in to continue.", "Open this page through Bedrock in a browser; it asks you to sign in.");
    checkAccess(pebble, user);
    return user;
  }
  const page = (handler: (request: Request) => Promise<Response>) => async (request: Request) => {
    try { return await handler(request); }
    catch (error) {
      const typed = asBedrockError(error, "OAUTH_FAILED", "Start again from the app.");
      return noticePage(errorStatus(typed), typed.message, escapeHtml(typed.hint), typed.code);
    }
  };
  const machine = (handler: (request: Request) => Promise<Response> | Response) => async (request: Request) => {
    try { return await handler(request); }
    catch (error) { console.error("OAuth endpoint failed", error); return failure(oauthError("server_error", "The authorization server failed; retry later.", 500)); }
  };
  const preflight = () => new Response(null, { status: 204, headers: CORS });
  // Behind the tunnel Cloudflare sets cf-connecting-ip and clients cannot forge it; locally everyone shares one bucket.
  const registrations = new Map<string, { start: number; count: number }>();
  function registrationAllowed(request: Request, now: number) {
    const address = request.headers.get("cf-connecting-ip") ?? "direct";
    if (registrations.size > 10_000) registrations.clear();
    let window = registrations.get(address);
    if (!window || now - window.start >= REGISTRATION_WINDOW) registrations.set(address, window = { start: now, count: 0 });
    return ++window.count <= REGISTRATIONS_PER_WINDOW;
  }

  async function authorize(request: Request) {
    const origin = requestOrigin(request);
    const post = request.method === "POST";
    if (post) requireOrigin(request, origin);
    const user = await signedUser(request);
    let params = new URL(request.url).searchParams;
    if (post) {
      const text = await readBody(request);
      if (text === null) return errorPage("Request too large", "Start again from the app.");
      params = new URLSearchParams(text);
    }
    const client = await slot("query", request, db => getClient(db, params.get("client_id") ?? ""));
    const parsed = parseAuthorization(params, client, pebble, origin);
    if ("page" in parsed) return parsed.page;
    if ("redirect" in parsed) return redirect(parsed.redirect, post ? 303 : 302);
    if (!post) return consentPage(pebble, user, parsed);
    if (params.get("decision") !== "allow") return redirect(redirectWith(parsed.redirectUri, { error: "access_denied", error_description: "The user denied access.", state: parsed.state, iss: origin }), 303);
    const code = await slot("mutation", request, db => issueCode(db, { clientId: parsed.client.id, user, redirectUri: parsed.redirectUri, challenge: parsed.challenge, scope: parsed.scope, resource: parsed.resource }));
    return redirect(redirectWith(parsed.redirectUri, { code, state: parsed.state, iss: origin }), 303);
  }

  async function grants(request: Request) {
    if (request.method === "POST") requireOrigin(request, requestOrigin(request));
    const user = await signedUser(request);
    if (request.method === "POST") {
      const id = new URLSearchParams(await readBody(request) ?? "").get("id") ?? "";
      await slot("mutation", request, db => revokeUserGrant(db, user.id, id));
      return redirect(OAUTH_PATHS.grants, 303);
    }
    return grantsPage(pebble, user, await slot("query", request, db => listGrants(db, user.id)));
  }

  // Clients refresh on 401 and before expiry, so two requests (or a retry after a lost response) can carry the same
  // refresh token. Within a short grace they get the answer already given instead of tripping reuse detection.
  const recentRefreshes = new Map<string, { clientId: string; tokens: TokenSet; until: number }>();
  function refresh(db: Database, client: Client, presented: string, resource: string | null) {
    const now = Date.now();
    for (const [key, entry] of recentRefreshes) if (entry.until <= now) recentRefreshes.delete(key);
    const key = sha256(presented);
    const recent = recentRefreshes.get(key);
    if (recent?.clientId === client.id && db.query("SELECT 1 FROM _bedrock_oauth_grants WHERE refresh_hash = ?").get(sha256(recent.tokens.refresh_token))) return recent.tokens;
    const result = refreshGrant(db, pebble, client, presented, resource, now);
    if (!isOAuthError(result)) recentRefreshes.set(key, { clientId: client.id, tokens: result, until: now + REFRESH_GRACE });
    return result;
  }

  async function token(request: Request) {
    const form = await readForm(request);
    if (isOAuthError(form)) return failure(form);
    const credentials = clientCredentials(request, form);
    const basic = request.headers.get("authorization")?.startsWith("Basic ") === true;
    if (isOAuthError(credentials)) return failure(credentials, basic);
    const resource = normalizeResource(form.get("resource"));
    if (isOAuthError(resource)) return failure(resource);
    const result = await slot("mutation", request, db => {
      const client = authenticateClient(db, credentials);
      if (isOAuthError(client)) return client;
      const grantType = form.get("grant_type");
      if (grantType === "authorization_code") return exchangeCode(db, { client, code: form.get("code") ?? "", verifier: form.get("code_verifier") ?? "", redirectUri: form.get("redirect_uri"), resource });
      if (grantType === "refresh_token") return refresh(db, client, form.get("refresh_token") ?? "", resource);
      return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
    });
    return isOAuthError(result) ? failure(result, basic) : json(result);
  }

  async function revoke(request: Request) {
    const form = await readForm(request);
    if (isOAuthError(form)) return failure(form);
    const credentials = clientCredentials(request, form);
    const basic = request.headers.get("authorization")?.startsWith("Basic ") === true;
    if (isOAuthError(credentials)) return failure(credentials, basic);
    const value = form.get("token");
    if (!value) return failure(oauthError("invalid_request", "Missing token."));
    const result = await slot("mutation", request, db => {
      const client = authenticateClient(db, credentials);
      if (isOAuthError(client)) return client;
      revokeToken(db, client, value);
      return null;
    });
    return result ? failure(result, basic) : json({});
  }

  async function register(request: Request) {
    if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) return failure(oauthError("invalid_client_metadata", "Send application/json."));
    const text = await readBody(request);
    if (text === null) return failure(oauthError("invalid_client_metadata", "Registration is too large.", 413));
    let body: unknown;
    try { body = JSON.parse(text); } catch { return failure(oauthError("invalid_client_metadata", "Body is not valid JSON.")); }
    const registration = parseRegistration(body);
    if (isOAuthError(registration)) return failure(registration);
    const now = Date.now();
    if (!registrationAllowed(request, now)) return failure(oauthError("temporarily_unavailable", "Too many registrations from this address; retry in a few minutes.", 429));
    const client = await slot("mutation", request, db => registerClient(db, registration, now));
    if (isOAuthError(client)) return failure(client);
    return json({
      client_id: client.id, client_id_issued_at: Math.floor(now / 1000), ...(client.secret ? { client_secret: client.secret, client_secret_expires_at: 0 } : {}),
      client_name: registration.name, redirect_uris: registration.redirectUris, token_endpoint_auth_method: registration.authMethod,
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    }, 201);
  }

  function authorizationServer(request: Request) {
    const origin = requestOrigin(request);
    return json({
      issuer: origin, authorization_endpoint: origin + OAUTH_PATHS.authorize, token_endpoint: origin + OAUTH_PATHS.token,
      registration_endpoint: origin + OAUTH_PATHS.register, revocation_endpoint: origin + OAUTH_PATHS.revoke,
      response_types_supported: ["code"], response_modes_supported: ["query"], grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: AUTH_METHODS, revocation_endpoint_auth_methods_supported: AUTH_METHODS,
      authorization_response_iss_parameter_supported: true, ...scopeField,
    });
  }
  // RFC 9728 §3.3: the resource must equal the identifier the well-known URL was built from.
  function protectedResource(request: Request) {
    const origin = requestOrigin(request);
    const suffix = new URL(request.url).pathname.slice(OAUTH_PATHS.protectedResource.length);
    return json({ resource: `${origin}${suffix || "/"}`, authorization_servers: [origin], bearer_methods_supported: ["header"], resource_name: pebble.name, ...scopeField });
  }

  return {
    [OAUTH_PATHS.authorizationServer]: { GET: machine(authorizationServer), OPTIONS: preflight },
    [OAUTH_PATHS.protectedResource]: { GET: machine(protectedResource), OPTIONS: preflight },
    [`${OAUTH_PATHS.protectedResource}/*`]: { GET: machine(protectedResource), OPTIONS: preflight },
    [OAUTH_PATHS.register]: { POST: machine(register), OPTIONS: preflight },
    [OAUTH_PATHS.token]: { POST: machine(token), OPTIONS: preflight },
    [OAUTH_PATHS.revoke]: { POST: machine(revoke), OPTIONS: preflight },
    [OAUTH_PATHS.authorize]: { GET: page(authorize), POST: page(authorize) },
    [OAUTH_PATHS.grants]: { GET: page(grants), POST: page(grants) },
  };
}
