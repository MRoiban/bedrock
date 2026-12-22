# Access, public routes, tokens and OAuth

Part of the [author guide](../AGENTS.md).

## Authentication, authorization and trust

Google OAuth and sessions belong to the daemon; identity is global, access is per
pebble. Configure Google's redirect URI as `https://auth.<domain>/callback`.
The daemon checks access before normal pebble routes and strips external identity
headers/session cookies. Each child receives a separately derived signing secret;
functions and sync verify signed identity too. The child also checks access for normal custom routes, including anonymous
requests; expose pebbles through the daemon, not their child port.

`"users"` permits all signed-in users, not only row owners. Queries and mutations
must enforce row authorization explicitly (e.g. filter `ownerId` and check it
before update/delete). Creators are configured on the server. Public handlers
must handle `user === null`. Jobs always have `user: null` and bypass pebble access
checks; they are trusted server code. Bucket access still applies in jobs.

Session/browser writes and WebSocket upgrades require the exact pebble Origin. Browser
clients supply cookies/Origin automatically. Non-browser calls without a pebble bearer must
provide Origin; use the SDK for normal requests. A signed-in account refused by a
pebble's access gets a 403 page with a "Sign out and switch account" button; you
need not build one. Daemon errors, 404 and stopped-pebble 503 responses are
styled HTML for browser navigations and JSON/text otherwise; your own route errors are unchanged. Logout closes the session's
sockets; expiry/revocation is checked periodically. WebSocket traffic alone does
not slide the 30-day session expiry.

Creators and their code are trusted. Pebbles have no OS isolation and can access
server files as the daemon user. Security boundaries protect against end users
and the internet, not hostile creators. Unscoped deploy tokens grant full daemon management; scoped tokens grant only named actions on matching pebble globs.

### Public HTTP routes

Use `publicRoute` from `bedrock` for anonymous HTTP endpoints on a protected
pebble. It composes with detached work:

```ts
routes: {
  "GET /agents.md": publicRoute(() => new Response(doc, {
    headers: { "content-type": "text/markdown; charset=utf-8" },
  })),
  "GET /health": publicRoute(detached(() => new Response("ok"))),
}
```

Only HTTP entries in `routes` qualify; sockets, functions and storage cannot be
marked public, and public wildcard (`*`) keys are rejected. Public keys must
use normalized paths without repeated slashes or dot segments. It is allowed and
redundant on `access: "public"`. The daemon matches normalized paths by exact,
case-sensitive segments; `:param` matches one nonempty segment. Extra/trailing
slashes and encoded static spellings do not match. HEAD can fall back to GET.
The child checks the actual selected handler, so private static/HEAD overrides
still deny anonymous access. Reserved `/_bedrock` paths never qualify. Protected
pebbles with a Bun HTML entry must namespace public GET/HEAD parameter routes:
root patterns like `/:id` are rejected at load because generated bundle assets
would override their handlers. Static public paths such as `/agents.md` work.

These handlers always see `user: null` and `token: null`, even when callers send
valid credentials. The daemon skips session resolution, Origin checks and login
redirects, removes all Cookie, Authorization and x-bedrock-* headers, and sends
no identity; the child repeats credential stripping. Public routes need no token
grant, but `route:<exact key>` remains a valid registered token permission.
Deploy output and `bedrock ls` list public routes (JSON: `public_routes`), including
stopped releases.

Author security checklist:

- Treat every input as untrusted; never return user data or secrets.
- Bound request size and work yourself. There is no built-in rate limit.
- Never call paid upstreams on anonymous input.
- Prefer GET for static documentation and health responses.
- Keep anything private on normal routes.

### Pebble tokens for native clients

Enable `tokens: true`. Create tokens through a browser-authenticated mutation;
return the raw value once and save it securely. Deploy tokens must never be used
for pebble uploads. For example, save this as `pebble.ts`:

```ts
import { definePebble, mutation, bucket } from "bedrock";
const uploads = bucket("uploads", { maxSize: "50mb", access: "owner" });
export default definePebble({
  name: "uploads", access: "users", tokens: true, storage: [uploads],
  mutations: {
    createUploadToken: mutation(ctx => ctx.tokens.create({
      name: "ShareX", permissions: ["route:POST /api/upload"],
    })),
  },
  queries: {},
  routes: { "POST /api/upload": async (request, _server, ctx) => {
    const file = await ctx.storage.put(uploads, request.body!, {
      name: request.headers.get("x-filename") ?? "upload",
      mime: request.headers.get("content-type") ?? "application/octet-stream",
    });
    return Response.json(file, { status: 201 });
  } },
});
```

Call `createUploadToken` from your signed-in browser; use the returned `token`:

```sh
curl https://uploads.example.com/api/upload \
  -H "Authorization: Bearer $PEBBLE_TOKEN" \
  -H "Content-Type: image/png" -H "X-Filename: screenshot.png" \
  --data-binary @screenshot.png
```

`ctx.tokens.list()` returns only your non-revoked metadata. Create/revoke require
write slots and participate in the transaction; token callers cannot mint tokens
or revoke another user's token. Disabled APIs throw `TOKENS_DISABLED`.
`ctx.token` (also on detached contexts) is `{ id, name, permissions, effective,
profiles, metadata, caller? }` or null (`caller` names the pebble a [connection](connections.md#being-called) was made for); jobs always get null. Expiry is an optional future
Unix millisecond timestamp.

Permissions default to deny: `*`, `query:<name>`, `mutation:<name>`,
`route:<exact METHOD /path-pattern>`, `socket:<registered /path>`,
`files:<bucket>:upload|read|delete`, and `profile:<name>`.

Prefer profiles for tokens a client keeps for a long time, so new operations do
not require re-minting:

```ts
export default definePebble({
  name: "chrono", access: "users",
  tokens: { profiles: { device: ["query:entries", "mutation:track"] } },
  mutations: {
    pairDevice: mutation(ctx => ctx.tokens.create({
      name: "Phone", permissions: ["profile:device"], metadata: { kind: "device" },
    })),
  },
  // ...
});
```

Profiles expand from the running config on every request: add an operation to
`device` and deploy, and every existing `profile:device` token can call it.
Profile entries must be registered explicit permissions (no `*`, no nested
`profile:`), and names match `^[a-z][a-z0-9-]{0,47}$`; mistakes fail at load with
`INVALID_TOKEN_PROFILE`. Authorize with `ctx.token.effective`; `permissions` stays
the stored grants. A profile removed from config grants nothing and appears in
`ctx.tokens.list()` as `unknownProfiles`. Use `metadata` (≤32 string values, ≤4 KB
JSON, else `INVALID_TOKEN_METADATA`) to label a token's kind instead of guessing
from its permissions; it is returned by `list()` and on `ctx.token`.
Targets must exist in the registered maps. Chunk operations require upload,
and WS sync requires `*`. Grants supplement user, row, and bucket authorization;
current pebble access policies still apply to the stored user snapshot. Invalid,
expired, or revoked tokens return JSON 401 with a new-token hint.

Native bearer calls without a session cookie need no Origin. Any session cookie
keeps the normal CSRF rules and suppresses bearer authentication; signed identity
wins. Browser extensions needing cross-origin CORS are not yet supported.
`createClient<typeof pebble>({ url, token, sync: false })` sends Authorization and
omits cookies for function/storage calls. Bun supports token WebSockets through
headers; browser token clients use HTTP polling because browser WebSockets
cannot set Authorization. `fileUrl()` returns a URL only; download it with a
bearer-authenticated fetch rather than embedding it as a browser image URL.

### OAuth for MCP connectors and other apps

To let an outside app (a claude.ai or ChatGPT connector, Claude Code, a native app)
act as a user on your pebble, make the pebble an OAuth 2.1 provider:

```ts
export default definePebble({
  name: "notes-mcp", access: "creators",
  tokens: { profiles: { mcp: ["route:POST /mcp"] }, oauth: ["mcp"] },
  routes: { "POST /mcp": (request, _server, ctx) => handleMcp(request, ctx.user!) },
});
```

Give people the URL of the endpoint (`https://notes-mcp.example.com/mcp`); the app
discovers everything else. Bedrock serves the discovery documents and handles
registration, PKCE, the consent screen (with the normal Bedrock sign-in), tokens,
refresh and revocation. Your handler sees an ordinary pebble token:
`ctx.user` is the person who approved, `ctx.token.name` is the app's name, and the
token's permissions are the granted profiles, so the access policy and profile
checks you already have apply unchanged.

- `oauth: ["mcp", ...]` offers those token profiles as OAuth scopes (apps get all
  of them unless they ask for fewer). `oauth: true` grants `*` instead (everything
  the user could do).
- An unauthenticated call gets `401` with `WWW-Authenticate: Bearer resource_metadata=...`,
  which is how apps find the flow. On an `access: "public"` pebble Bedrock can't
  tell that a route needs a user, so make it throw
  `BedrockError("UNAUTHENTICATED", ...)` when `ctx.user` is null.
- People see and revoke their grants at `/_bedrock/oauth/grants` on the pebble.
  Grants also appear in `ctx.tokens.list()` and `ctx.tokens.revoke(id)` ends them.
- For an app that wants manually entered client credentials, register one
  yourself and paste the result into the app (finish signing in within a day, or
  the unused registration is forgotten):

```sh
curl -X POST https://notes-mcp.example.com/_bedrock/oauth/register \
  -H 'content-type: application/json' \
  -d '{"client_name":"ChatGPT","redirect_uris":["https://chatgpt.com/connector_platform_oauth_redirect"],"token_endpoint_auth_method":"client_secret_post"}'
```

- `bedrock dev` signs in with the fake login, so agents can run the whole flow
  locally against `http://<name>.localhost:<port>/mcp`.

Exact endpoints and limits are in the reference (`docs/reference.md`, "OAuth provider").
