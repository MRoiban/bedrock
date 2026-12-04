/** An RFC 6749 / 7591 error. Returned as a value, never thrown through a slot: OAuth refusals are not server errors. */
export interface OAuthError { error: string; description: string; status?: number }
export const oauthError = (error: string, description: string, status?: number): OAuthError => ({ error, description, ...(status ? { status } : {}) });
export const isOAuthError = (value: unknown): value is OAuthError => !!value && typeof value === "object" && typeof (value as OAuthError).error === "string" && typeof (value as OAuthError).description === "string";

export type AuthMethod = "none" | "client_secret_post" | "client_secret_basic";
export const AUTH_METHODS: readonly AuthMethod[] = ["none", "client_secret_post", "client_secret_basic"];
export interface Registration { name: string; redirectUris: string[]; authMethod: AuthMethod }

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);
// Schemes a browser would execute or read locally instead of handing to an app.
const UNSAFE_SCHEMES = new Set(["javascript:", "data:", "file:", "blob:", "vbscript:", "about:", "filesystem:", "ws:", "wss:", "ftp:"]);

function parse(value: string) {
  try { return new URL(value); } catch { return null; }
}
const isLoopback = (url: URL) => url.protocol === "http:" && LOOPBACK.has(url.hostname);

/** HTTPS anywhere, HTTP only on loopback (RFC 8252), or a native app's private scheme. */
export function redirectUriProblem(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > 2000) return "must be a URL of at most 2000 characters";
  const url = parse(value);
  if (!url) return "is not an absolute URL";
  if (url.hash || value.includes("#")) return "must not contain a fragment";
  if (url.username || url.password) return "must not contain credentials";
  if (url.protocol === "https:") return url.hostname ? null : "needs a host";
  if (url.protocol === "http:") return isLoopback(url) ? null : "may use http only on 127.0.0.1, [::1] or localhost";
  if (UNSAFE_SCHEMES.has(url.protocol) || !/^[a-z][a-z0-9+.-]*:$/.test(url.protocol)) return `uses a forbidden scheme (${url.protocol})`;
  return null;
}

// Raw-string form, so only the port may differ: no userinfo, no normalization of the path or query.
const LOOPBACK_URI = /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost)(?::\d{1,5})?(\/[^#]*)?$/;
/** Exact match, except that loopback redirects may use any port (RFC 8252 §7.3): native apps pick one at run time. */
export function matchRedirect(registered: readonly string[], requested: string) {
  if (registered.includes(requested)) return true;
  const want = LOOPBACK_URI.exec(requested);
  if (!want || redirectUriProblem(requested)) return false;
  return registered.some(candidate => {
    const have = LOOPBACK_URI.exec(candidate);
    return !!have && have[1] === want[1] && (have[2] ?? "") === (want[2] ?? "");
  });
}

/** The CSP form-action source that lets the consent form's redirect reach the app. */
export function redirectSource(redirectUri: string) {
  const url = new URL(redirectUri);
  return url.protocol === "http:" || url.protocol === "https:" ? url.origin : url.protocol;
}

export function parseRegistration(body: unknown): Registration | OAuthError {
  const invalid = (what: string) => oauthError("invalid_client_metadata", what);
  if (!body || typeof body !== "object" || Array.isArray(body)) return invalid("Send a JSON object.");
  const input = body as Record<string, unknown>;
  const uris = input.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10) return oauthError("invalid_redirect_uri", "redirect_uris must list 1 to 10 URLs.");
  for (const uri of uris) {
    const problem = redirectUriProblem(uri);
    if (problem) return oauthError("invalid_redirect_uri", `Redirect URI ${String(uri).slice(0, 200)} ${problem}.`);
  }
  // RFC 7591 §2: the default method is client_secret_basic.
  const authMethod = input.token_endpoint_auth_method ?? "client_secret_basic";
  if (!AUTH_METHODS.includes(authMethod as AuthMethod)) return invalid(`token_endpoint_auth_method must be one of ${AUTH_METHODS.join(", ")}.`);
  const grants = input.grant_types ?? ["authorization_code"];
  if (!Array.isArray(grants) || grants.some(grant => grant !== "authorization_code" && grant !== "refresh_token")) return invalid("grant_types may contain only authorization_code and refresh_token.");
  const responses = input.response_types ?? ["code"];
  if (!Array.isArray(responses) || responses.some(type => type !== "code")) return invalid("response_types may contain only code.");
  if (input.client_name !== undefined && typeof input.client_name !== "string") return invalid("client_name must be a string.");
  // The name is chosen by the app and shown on the consent screen; keep it printable and short.
  const name = (input.client_name as string | undefined ?? "").replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, "").trim().slice(0, 80) || "Unnamed app";
  return { name, redirectUris: [...new Set(uris as string[])], authMethod: authMethod as AuthMethod };
}

/** Client id and secret from HTTP Basic (RFC 6749 §2.3.1, form-encoded halves) or the form body. */
export function clientCredentials(request: Request, form: URLSearchParams): { id: string; secret: string | null } | OAuthError {
  const header = request.headers.get("authorization");
  let basic: { id: string; secret: string } | null = null;
  if (header?.startsWith("Basic ")) {
    try {
      const decoded = atob(header.slice(6).trim());
      const colon = decoded.indexOf(":");
      if (colon < 0) throw new Error("no colon");
      basic = { id: decodeURIComponent(decoded.slice(0, colon).replace(/\+/g, " ")), secret: decodeURIComponent(decoded.slice(colon + 1).replace(/\+/g, " ")) };
    } catch { return oauthError("invalid_client", "Malformed Basic credentials.", 401); }
  }
  const formId = form.get("client_id");
  if (basic && formId !== null && formId !== basic.id) return oauthError("invalid_request", "client_id differs from the Basic credentials.");
  if (basic && form.has("client_secret")) return oauthError("invalid_request", "Send the client secret once, in Basic or in the body.");
  const id = basic?.id ?? formId;
  if (!id) return oauthError("invalid_client", "Missing client_id.", 401);
  return { id, secret: basic?.secret ?? form.get("client_secret") };
}
