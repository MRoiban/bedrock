# Secrets, deploy tokens and session links

Part of the [author guide](../AGENTS.md).

## Secrets, scoped deploy tokens and service tokens

```sh
bedrock secrets ls upty --json
printf '%s' "$DISCORD_TOKEN" | bedrock secrets set upty DISCORD_TOKEN --restart
bedrock secrets unset upty DISCORD_TOKEN --yes --restart
bedrock token revoke <id> --yes
bedrock token create --name manager --pebbles "upty,bot-*" --actions deploy,lifecycle,logs,secrets,status,service-tokens --json
```

GET/PUT `/api/pebbles/:name/secrets` return
`{ ok: true, value: { secrets: [{ name, updatedAt }] } }` without secret values.
PUT accepts `{ set?: Record<string,string>, unset?: string[],
restart?: boolean }`, even before first deploy (restart requires a deployment).
Names match `^[A-Z][A-Z0-9_]{0,63}$`; runtime and OS environment controls are
reserved. Values come from stdin or a hidden prompt, never CLI argv. Secrets are
private `$BEDROCK_HOME/pebbles/<name>/secrets.json`, outside releases/data and
excluded from DB/directory backups; back up credentials separately. Every launch
receives an allow-listed host environment, then pebble secrets, then reserved
`BEDROCK_*` values, including `BEDROCK_API_URL` pointing to the loopback daemon API and
`BEDROCK_PUBLIC_URL`, the pebble's own address.
The allow-list contains runtime/OS essentials, locale (`LC_*` included), proxy
and certificate settings, matched case-insensitively. Supply credentials through
`bedrock secrets`, never the daemon/service environment. Attached dev sources
(`bedrock dev`) inherit the developer's full shell environment before these overlays.
Restart checks replacement health before retiring the old child; a failed restart leaves the secret update saved.

POST `/api/tokens` optionally accepts `{ name, scope: { pebbles: ["upty", "bot-*"],
actions: ["deploy", "lifecycle", "logs", "secrets", "status", "service-tokens", "monitor"] } }`.
Scoped tokens cannot manage tokens, self-update, backups, job control, host/config, or
unmatched pebbles (403 `FORBIDDEN`). Status/list endpoints filter matching pebbles.
`token ls` shows scope; unscoped tokens retain full access.

Use `bedrock token create --name monitor --pebbles "bot-*" --actions monitor --json`
for monitoring only. `monitor` permits GET status/list, matching pebble metrics, resources, lifecycle,
logs (including follow), errors/issue detail, and job history;
POST alert silence/test and matching error issue resolve/ignore; and reading, filing and
fixing matching [issue reports](observability.md#issue-reports). It excludes error
merge, error transition history, events history, job control, deploy/lifecycle changes,
secrets, tokens, service tokens, backups, self-update and sessions. Actions combine
additively. Fleet status/list filter matching pebbles and omit tunnel/session
presence just like `status`. Alert reads expose only matching pebble incidents,
their silences and matching checks; a token scoped to `*` sees the whole host,
including tunnel/backup incidents and alert delivery state. Silence requires an exact visible incident fingerprint
(403 otherwise); there is no removal endpoint. Alert test sends a global test
notification without disclosing global monitoring data.
Status rows include read-only `backup: { last_success_at, interval_ms }` (Unix ms
of the last successful backup, null if unknown; configured interval ms, null if
unconfigured), without granting backup operations or revealing other backup state.

POST `/api/pebbles/:name/service-tokens` with `{ name, permissions: string[] }`
returns `{ ok: true, value: { id, token } }`; DELETE the same path plus `/:id`
returns `{ ok: true, value: { revoked: true } }`. Target must be running
with `tokens: true`. Tokens are
ordinary pebble `brk_` tokens owned by the calling deploy token's creator, minted
through child IPC in an executor mutation slot with `ctx.tokens.create` permission
validation. `bedrock pebble-token create <pebble> --name <name> --permissions <a,b>`
prints the token once; `pebble-token revoke <pebble> <id> --yes` revokes it.
There is no service-token list API or CLI `ls`.

Both commands accept `--as <email>` (API `?as=<email>`). Only the exact local admin
token from `$BEDROCK_HOME/admin-token` may select another existing configured
creator, including through the tunnel; source address is never an authorization
boundary. Unknown email returns `CREATOR_NOT_FOUND`; a non-creator or unauthorized
identity switch returns `FORBIDDEN` (403 with repair hints). No user or creator is
created. This adds no real power to the host user who already runs trusted daemon
code (ARCHITECTURE.md §8). Creator login tokens retain their own identity; `--as`
may repeat that email but cannot select someone else. Ownerless legacy/manual
tokens remain refused, even with `--as`. `TOKEN_OWNER_REQUIRED` points to these
server commands or browser-computer login. `TOKENS_DISABLED` and
`PEBBLE_STOPPED` return 409; `INVALID_TOKEN_PERMISSION` returns 400.
All daemon API successes use
`{ ok: true, value }`; errors use `{ ok: false, error: { code, message, hint } }`.
Secrets/service-token responses retain `Cache-Control: no-store`; CLI JSON output
is unchanged.

### One-time creator sign-in for deployed pages

`bedrock session create <pebble> [--ttl 15m] [--as <email>] [--json]` returns
`{ ok: true, command: "session create", value: { url, expiresAt } }`. It accepts
`--url`/`--token` and calls POST `/api/pebbles/:name/sessions[?as=<email>]` with
`{ ttl?: "15m" }`. The pebble must be deployed. Only unscoped tokens can mint
links; existing-creator selection follows the same rules as service tokens.
TTL uses integer `s`, `m`, or `h`, defaults to 15 minutes, and is positive and at
most 1 hour. The link and session expire at issuance plus TTL; expiry never slides.

Open the returned URL in the browser and press **Sign in**. The secret is in a
fragment, removed from history by a CSP-hashed script, then sent only in the
confirmation POST body. JavaScript is required. GET scanners cannot consume it,
and the secret is absent from HTTP URLs, referrers and Bedrock logs. The daemon
stores only its hash. Redemption requires the exact pebble Origin and atomically
consumes the link and creates the ordinary session. Unknown, expired or reused
secrets submitted to the form get a styled error page. Success redirects to a
clean pebble root with `Referrer-Policy: no-referrer`; responses are not cached.
The link is bound to one pebble, but its resulting cookie carries the ordinary
**global creator identity** until the fixed expiry. A leaked unused link grants
that identity to its first redeemer. No pebble changes are needed; use temporary
homes and fake users for tests, never real creator cookies.
