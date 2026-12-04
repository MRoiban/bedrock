import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { startDaemon } from "../src/daemon";
import { tempDirectory } from "./helpers";

const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const CHATGPT = "https://chatgpt.com/connector_platform_oauth_redirect";
const pkce = () => {
  const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  return { verifier, challenge: new Bun.CryptoHasher("sha256").update(verifier).digest("base64url") };
};

async function oauthDaemon() {
  const temp = tempDirectory();
  const dir = join(temp.dir, "pebble");
  await Bun.write(join(dir, "pebble.ts"), `
    import { definePebble, query, mutation } from ${JSON.stringify(resolve(import.meta.dir, "../src/index.ts"))};
    export default definePebble({ name: "mcp", access: { allow: ["alice@example.test"] },
      tokens: { profiles: { mcp: ["route:POST /mcp"], read: ["query:who"] }, oauth: ["mcp", "read"] },
      queries: { who: query(ctx => ctx.user), list: query(ctx => ctx.tokens.list()) },
      routes: { "POST /mcp": (_request, _server, ctx) => Response.json({ user: ctx.user, token: ctx.token }), "POST /other": () => Response.json("other") },
    });
  `);
  const daemon = await startDaemon({ home: join(temp.dir, "home"), domain: "localhost", dev: true, port: 0, devPebble: { name: "mcp", dir } });
  const origin = `http://mcp.localhost:${daemon.server.port}`;
  const host = new URL(origin).host;
  // Like a real client: the URL names the pebble's public origin, the socket goes to the daemon.
  const call = (url: string, init: RequestInit = {}) => {
    const target = new URL(url, origin);
    return fetch(new URL(target.pathname + target.search, daemon.server.url), { ...init, redirect: "manual", headers: { host, ...init.headers } });
  };
  const form = (body: Record<string, string>, headers: Record<string, string> = {}) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(body) });
  const login = async (email: string) => {
    const response = await call("/_bedrock/dev-login", { method: "POST", headers: { origin }, body: new URLSearchParams({ email }) });
    return response.headers.get("set-cookie")!.split(";")[0]!;
  };
  return { daemon, temp, origin, call, form, login };
}

test("an MCP client discovers, registers, authorizes, calls, refreshes and revokes through the daemon", async () => {
  const { daemon, temp, origin, call, form, login } = await oauthDaemon();
  try {
    // 1. The first unauthenticated call (no Origin, as server-side clients send it) points at the metadata.
    const refused = await call("/mcp", { method: "POST", body: "{}" });
    expect(refused.status).toBe(401);
    const challenge = refused.headers.get("www-authenticate")!;
    expect(challenge).toBe(`Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
    // Stray cookies (a CDN's, say) must not turn the challenge into an Origin refusal.
    const stray = await call("/mcp", { method: "POST", headers: { cookie: "own=1" }, body: "{}" });
    expect(stray.status).toBe(401);
    expect(stray.headers.get("www-authenticate")).toBe(challenge);
    const resourceMetadata = await (await call(/resource_metadata="([^"]+)"/.exec(challenge)![1]!)).json();
    expect(resourceMetadata).toMatchObject({ resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["mcp", "read"] });
    expect((await (await call("/.well-known/oauth-protected-resource")).json()).resource).toBe(`${origin}/`);
    const metadataResponse = await call(`${resourceMetadata.authorization_servers[0]}/.well-known/oauth-authorization-server`, { headers: { cookie: "bedrock_session=ignored" } });
    expect(metadataResponse.headers.get("access-control-allow-origin")).toBe("*");
    const metadata = await metadataResponse.json();
    expect(metadata).toMatchObject({ issuer: origin, authorization_endpoint: `${origin}/_bedrock/oauth/authorize`, code_challenge_methods_supported: ["S256"], authorization_response_iss_parameter_supported: true });
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
    expect((await call(metadata.token_endpoint, { method: "OPTIONS", headers: { origin: "https://inspector.example", "access-control-request-method": "POST" } })).status).toBe(204);

    // 2. Dynamic registration, as claude.ai sends it; unsafe redirects are refused.
    const register = (body: unknown) => call(metadata.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const registered = await register({ client_name: "Claude", redirect_uris: [CLAUDE], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" });
    expect(registered.status).toBe(201);
    const claude = await registered.json();
    expect(claude.client_secret).toBeUndefined();
    for (const uri of ["javascript:alert(1)", "http://evil.example/cb", "https://claude.ai/cb#frag", "data:text/html,x"]) {
      const bad = await register({ redirect_uris: [uri], token_endpoint_auth_method: "none" });
      expect(bad.status).toBe(400);
      expect((await bad.json()).error).toBe("invalid_redirect_uri");
    }
    const chatgpt = await (await register({ client_name: "ChatGPT", redirect_uris: [CHATGPT], token_endpoint_auth_method: "client_secret_post" })).json();
    expect(chatgpt.client_secret).toStartWith("brks_");

    // 3. Authorization: login redirect, consent, Origin/CSRF, no open redirects.
    const authorizeUrl = (client: string, redirect: string, overrides: Record<string, string | null> = {}) => {
      const url = new URL(metadata.authorization_endpoint);
      const params = { response_type: "code", client_id: client, redirect_uri: redirect, state: "xyz", code_challenge: pkce().challenge, code_challenge_method: "S256", scope: "mcp read", resource: `${origin}/mcp`, ...overrides };
      for (const [key, value] of Object.entries(params)) if (value !== null) url.searchParams.set(key, value);
      return url.toString();
    };
    const html = { accept: "text/html" };
    const anonymous = await call(authorizeUrl(claude.client_id, CLAUDE), { headers: html });
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get("location")).toStartWith(`${origin}/_bedrock/dev-login?return=`);
    const alice = await login("alice@example.test");
    const consent = await call(authorizeUrl(claude.client_id, CLAUDE), { headers: { ...html, cookie: alice } });
    expect(consent.status).toBe(200);
    expect(consent.headers.get("content-security-policy")).toContain("form-action 'self' https://claude.ai");
    const page = await consent.text();
    expect(page).toContain("Allow Claude to use mcp?");
    expect(page).toContain("alice@example.test");
    for (const [overrides, client] of [[{ redirect_uri: "https://evil.example/cb" }, claude.client_id], [{}, "unknown"], [{ redirect_uri: CHATGPT }, claude.client_id]] as const) {
      const response = await call(authorizeUrl(client, CLAUDE, overrides), { headers: { ...html, cookie: alice } });
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
    }
    for (const overrides of [{ code_challenge_method: "plain" }, { code_challenge: null }, { resource: "https://other.example/mcp" }, { response_type: "token" }]) {
      const response = await call(authorizeUrl(claude.client_id, CLAUDE, overrides), { headers: { ...html, cookie: alice } });
      expect(response.status).toBe(302);
      const location = new URL(response.headers.get("location")!);
      expect(location.origin + location.pathname).toBe(CLAUDE);
      expect(location.searchParams.get("state")).toBe("xyz");
      expect(location.searchParams.get("error")).toBeTruthy();
    }
    const bob = await login("bob@example.test");
    expect((await call(authorizeUrl(claude.client_id, CLAUDE), { headers: { ...html, cookie: bob } })).status).toBe(403);

    const approve = async (client: { client_id: string }, redirect: string, extra: Record<string, string> = {}, headers: Record<string, string> = { cookie: alice, origin }) => {
      const { verifier, challenge } = pkce();
      const params = new URL(authorizeUrl(client.client_id, redirect, { code_challenge: challenge, ...extra })).searchParams;
      params.set("decision", "allow");
      const response = await call(metadata.authorization_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: params });
      return { response, verifier, location: response.headers.get("location") ? new URL(response.headers.get("location")!) : null };
    };
    expect((await approve(claude, CLAUDE, {}, { cookie: alice })).response.status).toBe(403);
    expect((await approve(claude, CLAUDE, {}, { cookie: alice, origin: "https://evil.example" })).response.status).toBe(403);
    const minted = await (await call("/_bedrock/q/list", { method: "POST", headers: { cookie: alice, origin }, body: "null" })).json();
    expect(minted.value).toEqual([]);
    const denied = await call(metadata.authorization_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: alice, origin }, body: new URLSearchParams({ ...Object.fromEntries(new URL(authorizeUrl(claude.client_id, CLAUDE)).searchParams), decision: "deny" }) });
    expect(new URL(denied.headers.get("location")!).searchParams.get("error")).toBe("access_denied");

    const exchange = (code: string, verifier: string, client: Record<string, string> = { client_id: claude.client_id }, redirect = CLAUDE) =>
      call(metadata.token_endpoint, form({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirect, resource: `${origin}/mcp`, ...client }));
    const connect = async () => {
      const { response, verifier, location } = await approve(claude, CLAUDE);
      expect(response.status).toBe(303);
      expect(location!.origin + location!.pathname).toBe(CLAUDE);
      expect(location!.searchParams.get("state")).toBe("xyz");
      expect(location!.searchParams.get("iss")).toBe(origin);
      const code = location!.searchParams.get("code")!;
      const tokens = await exchange(code, verifier);
      expect(tokens.headers.get("cache-control")).toBe("no-store");
      return { code, verifier, tokens: await tokens.json() };
    };
    const mcp = (token: string, path = "/mcp") => call(path, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" });

    // 4. Token, authenticated call through the pebble's own policy and profiles.
    const first = await connect();
    expect(first.tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "mcp read" });
    expect(first.tokens.access_token).toStartWith("brk_");
    const answered = await mcp(first.tokens.access_token);
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject({ user: { email: "alice@example.test" }, token: { name: "Claude", permissions: ["profile:mcp", "profile:read"], effective: ["route:POST /mcp", "query:who"] } });
    expect((await mcp(first.tokens.access_token, "/other")).status).toBe(403);
    expect((await call("/_bedrock/q/who", { method: "POST", headers: { authorization: `Bearer ${first.tokens.access_token}` }, body: "null" })).status).toBe(200);
    const listed = await (await call("/_bedrock/q/list", { method: "POST", headers: { cookie: alice, origin }, body: "null" })).json();
    expect(listed.value.map((token: { name: string }) => token.name)).toEqual(["Claude"]);

    // A replayed code is refused and withdraws the grant it bought.
    const replay = await exchange(first.code, first.verifier);
    expect((await replay.json()).error).toBe("invalid_grant");
    const revokedCall = await mcp(first.tokens.access_token);
    expect(revokedCall.status).toBe(401);
    expect(revokedCall.headers.get("www-authenticate")).toContain('error="invalid_token"');

    // A wrong verifier consumes the code.
    const guessed = await approve(claude, CLAUDE);
    const code = guessed.location!.searchParams.get("code")!;
    expect((await (await exchange(code, pkce().verifier)).json()).error).toBe("invalid_grant");
    expect((await (await exchange(code, guessed.verifier)).json()).error).toBe("invalid_grant");

    // Another registered client holding the code can neither use nor burn it.
    const stolen = await approve(claude, CLAUDE);
    const thief = await (await register({ client_name: "Thief", redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" })).json();
    expect((await (await exchange(stolen.location!.searchParams.get("code")!, stolen.verifier, { client_id: thief.client_id })).json()).error).toBe("invalid_grant");
    expect((await exchange(stolen.location!.searchParams.get("code")!, stolen.verifier)).status).toBe(200);
    const unknownScope = await call(authorizeUrl(claude.client_id, CLAUDE, { scope: "admin" }), { headers: { ...html, cookie: alice } });
    expect(new URL(unknownScope.headers.get("location")!).searchParams.get("error")).toBe("invalid_scope");

    // 5. Refresh rotates both tokens; reusing any earlier refresh token revokes the grant.
    const second = await connect();
    const refresh = (token: string, client = claude.client_id, extra: Record<string, string> = {}) => call(metadata.token_endpoint, form({ grant_type: "refresh_token", refresh_token: token, client_id: client, ...extra }));
    expect((await (await refresh(second.tokens.refresh_token, claude.client_id, { resource: `${origin}/other` })).json()).error).toBe("invalid_target");
    expect((await (await refresh(second.tokens.refresh_token, thief.client_id)).json()).error).toBe("invalid_grant");
    const rotated = await (await refresh(second.tokens.refresh_token)).json();
    expect(rotated.refresh_token).not.toBe(second.tokens.refresh_token);
    expect((await mcp(second.tokens.access_token)).status).toBe(401);
    expect((await mcp(rotated.access_token)).status).toBe(200);
    const again = await (await refresh(rotated.refresh_token)).json();
    expect((await mcp(again.access_token)).status).toBe(200);
    expect((await (await refresh(second.tokens.refresh_token)).json()).error).toBe("invalid_grant");
    expect((await mcp(again.access_token)).status).toBe(401);
    expect((await (await refresh(again.refresh_token)).json()).error).toBe("invalid_grant");

    // Concurrent refreshes and a retry after a lost response get the same rotation, not a revocation.
    const racing = await connect();
    const [one, two] = await Promise.all([refresh(racing.tokens.refresh_token), refresh(racing.tokens.refresh_token)]);
    const [first1, first2] = [await one.json(), await two.json()];
    expect(first1.access_token).toBe(first2.access_token);
    expect((await (await refresh(racing.tokens.refresh_token)).json()).access_token).toBe(first1.access_token);
    expect((await mcp(first1.access_token)).status).toBe(200);
    const next = await (await refresh(first1.refresh_token)).json();
    expect((await mcp(next.access_token)).status).toBe(200);
    // Once the grace answer is stale, the old token is reuse again.
    expect((await (await refresh(racing.tokens.refresh_token)).json()).error).toBe("invalid_grant");
    expect((await mcp(next.access_token)).status).toBe(401);

    // 6. RFC 7009 revocation by the client; a confidential client must authenticate.
    const third = await connect();
    expect((await call(metadata.revocation_endpoint, form({ token: third.tokens.refresh_token, client_id: claude.client_id }))).status).toBe(200);
    expect((await mcp(third.tokens.access_token)).status).toBe(401);
    const gpt = await approve(chatgpt, CHATGPT, { resource: origin });
    expect(gpt.location!.searchParams.get("iss")).toBe(origin);
    const gptCode = gpt.location!.searchParams.get("code")!;
    const withoutSecret = await exchange(gptCode, gpt.verifier, { client_id: chatgpt.client_id }, CHATGPT);
    expect(withoutSecret.status).toBe(401);
    const gptApproval = await approve(chatgpt, CHATGPT, { resource: origin });
    const basic = `Basic ${btoa(`${encodeURIComponent(chatgpt.client_id)}:${encodeURIComponent(chatgpt.client_secret)}`)}`;
    const gptTokens = await (await call(metadata.token_endpoint, form({ grant_type: "authorization_code", code: gptApproval.location!.searchParams.get("code")!, code_verifier: gptApproval.verifier, redirect_uri: CHATGPT, resource: origin }, { authorization: basic }))).json();
    expect((await mcp(gptTokens.access_token)).status).toBe(200);

    // 7. The person sees and revokes what they granted.
    const fourth = await connect();
    const grants = await call("/_bedrock/oauth/grants", { headers: { ...html, cookie: alice } });
    const grantsPage = await grants.text();
    expect(grantsPage).toContain("Claude");
    expect(grantsPage).toContain("ChatGPT");
    const ids = [...grantsPage.matchAll(/name="id" value="([^"]+)"/g)].map(match => match[1]!);
    expect(ids).toHaveLength(3);
    expect(grantsPage).toContain("chatgpt.com");
    expect((await call("/_bedrock/oauth/grants", form({ id: ids[0]! }, { cookie: alice }))).status).toBe(403);
    expect((await call("/_bedrock/oauth/grants", form({ id: ids[0]! }, { authorization: `Bearer ${fourth.tokens.access_token}` }))).status).toBe(403);
    for (const id of ids) expect((await call("/_bedrock/oauth/grants", form({ id }, { cookie: alice, origin }))).status).toBe(303);
    expect((await mcp(fourth.tokens.access_token)).status).toBe(401);
    expect((await mcp(gptTokens.access_token)).status).toBe(401);
    expect(await (await call("/_bedrock/oauth/grants", { headers: { ...html, cookie: alice } })).text()).toContain("No app has access.");
  } finally { await daemon.stop(); temp.cleanup(); }
}, 30000);

test("a public OAuth pebble still asks for sign-in on consent and lets its routes send the challenge", async () => {
  const temp = tempDirectory();
  const dir = join(temp.dir, "pebble");
  await Bun.write(join(dir, "pebble.ts"), `
    import { definePebble, BedrockError } from ${JSON.stringify(resolve(import.meta.dir, "../src/index.ts"))};
    export default definePebble({ name: "open", access: "public", tokens: { oauth: true },
      routes: { "POST /mcp": (_request, _server, ctx) => {
        if (!ctx.user) throw new BedrockError("UNAUTHENTICATED", "Sign in.", "Connect the app.");
        return Response.json(ctx.user.email);
      } },
    });
  `);
  const daemon = await startDaemon({ home: join(temp.dir, "home"), domain: "localhost", dev: true, port: 0, devPebble: { name: "open", dir } });
  const origin = `http://open.localhost:${daemon.server.port}`;
  const call = (path: string, init: RequestInit = {}) => fetch(new URL(path, daemon.server.url), { ...init, redirect: "manual", headers: { host: new URL(origin).host, ...init.headers } });
  try {
    const metadata = await (await call("/.well-known/oauth-authorization-server")).json();
    expect(metadata.scopes_supported).toBeUndefined();
    const refused = await call("/mcp", { method: "POST", body: "{}" });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
    // With any cookie, the normal Origin rule is back.
    expect((await call("/mcp", { method: "POST", headers: { cookie: "own=1" }, body: "{}" })).status).toBe(403);
    const consent = await call("/_bedrock/oauth/authorize?client_id=x", { headers: { accept: "text/html" } });
    expect(consent.status).toBe(302);
    expect(consent.headers.get("location")).toStartWith(`${origin}/_bedrock/dev-login?return=`);
    expect((await call("/_bedrock/oauth/grants", { headers: { accept: "text/html" } })).status).toBe(302);
  } finally { await daemon.stop(); temp.cleanup(); }
}, 30000);
