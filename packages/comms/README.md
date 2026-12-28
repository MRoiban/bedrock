<img src="assets/icon.svg" width="64" height="64" alt="">

# comms

A Bedrock pebble at `https://comms.example.com`. Other pebbles, starting with Chrono, register as **clients**, get a token, and send messages through one HTTP API. comms decides how each message reaches the owner (email, Poke, ntfy phone push and Discord DM) and owns delivery: queueing, retries, rate limits and logs.

The API for client authors and agents is in [`docs/agents.md`](docs/agents.md), also served publicly at [GET /agents.md](https://comms.example.com/agents.md), alongside the downloadable [client helper](https://comms.example.com/client.ts) and [OpenAPI catalogue](https://comms.example.com/openapi.json).

## Layout

| Path | What it holds |
|---|---|
| `pebble.ts` | The pebble definition: routes, functions, services, jobs. |
| `src/schema.ts` | Tables. Migrations live in `migrations/`. |
| `src/api.ts` | `/api/v1` handlers. All of them are detached and use short `ctx.read`/`ctx.write` slots. |
| `src/messages.ts` | Validation, idempotency, rate limits and enqueueing. |
| `src/routing.ts` | Turns `to` + `channels`/`urgency` into deliveries. Pure, unit-tested. |
| `src/dispatcher.ts` | The only code that calls providers: claim under a lease, send outside any slot, record the result. |
| `src/channels/*` | One file per channel (`email`, `poke`, `ntfy`, `discord`, `log`), registered statically in `index.ts`. |
| `../bedrock/src/comms/` | `bedrock/comms`, the client pebbles import, and the standalone copy served at `/client.ts` for other apps. |
| `src/inbound.ts` | Validates inbound email, matches replies and stores raw MIME. |
| `worker/` | Standalone Cloudflare Email Routing Worker; installed, tested and deployed separately from the pebble. |
| `src/quiet.ts` | Quiet-hours math in the owner's time zone (DST-safe, Intl only). |
| `src/functions.ts` | Owner queries and mutations for the dashboard and admin CLI. |
| `scripts/admin.ts` | Dependency-free Bun CLI for creator-owned administration. |
| `web/` | Dashboard (React + `@bedrock/ui`): overview, messages, clients, destinations, settings. |
| `scripts/browser-dependencies.ts` | Bundler plugin (via `bunfig.toml`) that dedupes React for the file-linked UI package. |

## Development

```sh
bun install
bun run typecheck
bun test            # unit tests next to the code, e2e tests in test/; providers are mocked
bedrock dev         # http://comms.localhost:3000
```

comms is creators-only, and a fresh `bedrock dev` has no creators. Before the first run, create `.bedrock/daemon/config.json` with `{ "domain": "localhost", "port": 3000, "creators": ["you@example.com"] }`, then sign in as that address on the dev login page. The `me` destination is seeded from the first creator.

Under `bedrock dev` without secrets, every channel falls back to `log`, which prints messages to the console, so the whole flow works offline. After a schema change, run `bedrock db generate` and commit `migrations/`.

## Secrets

Set pebble secrets with `printf '%s' "$VALUE" | bedrock secrets set comms NAME --restart`.
Worker secrets use `bunx wrangler secret put NAME` from `worker/` when authorized.

| Secret | Purpose |
|---|---|
| `CF_ACCOUNT_ID` | REST transport: Cloudflare account that hosts Email Service (Workers Paid). |
| `CF_EMAIL_TOKEN` | REST transport: API token with **Email Sending: Edit** only. |
| `COMMS_MAIL_RELAY_URL` | Free relay transport: `https://comms-inbound.<account>.workers.dev`. |
| `COMMS_MAIL_RELAY_TOKEN` | Free relay transport: bearer token matching the Worker's `COMMS_RELAY_TOKEN`. |
| `COMMS_RELAY_TOKEN` | Worker secret only. Authenticates `POST /send`; use a long, random value. |
| `COMMS_INBOUND_TOKEN` | Worker secret only. Dedicated comms token for forwarding inbound replies. |
| `COMMS_MAIL_DOMAIN` | Sending domain. Defaults to `notify.example.com`. |
| `POKE_API_KEY` | Poke inbound API key (the same mechanism as `university-mail`). |
| `NTFY_TOPIC` | Phone push topic. Make it long and random: on public `ntfy.sh`, the topic name is the only secret. |
| `NTFY_URL` | Optional. Defaults to `https://ntfy.sh`; set it for a self-hosted server. |
| `NTFY_TOKEN` | Optional ntfy access token. |
| `DISCORD_BOT_TOKEN` | Discord application's bot token; server only. |
| `DISCORD_CLIENT_ID` | Discord application id. |
| `DISCORD_CLIENT_SECRET` | Discord OAuth2 client secret; server only. |
| `DISCORD_PUBLIC_KEY` | Discord application public key for signed interactions. |
| `COMMS_PUBLIC_URL` | Optional public origin for invite and Discord URLs; defaults to `https://comms.example.com`. |

A missing secret disables its channel instead of crashing comms. `/health` reports the channel as `unconfigured`, and deliveries on it fail with `CHANNEL_UNCONFIGURED` and a hint that names the secret.

Email needs either the two REST secrets or the two relay secrets. If both pairs are
set, REST takes precedence. The relay uses the free Email Routing `send_email`
binding and can send only to verified Email Routing destination addresses. Its
limit is **5 MiB of raw MIME**, including base64 bodies, attachments and headers;
a message that exceeds it fails permanently with a hint. Arbitrary recipients need
the REST transport and Workers Paid, as well as the client's external-recipient opt-in.

## Domain and DNS setup (manual, once)

1. **Use `notify.example.com` as the mail domain, not `comms.example.com`.** Pebble hostnames are tunnel CNAMEs, and a CNAME cannot coexist with the MX/TXT records mail needs. Explicit DNS records for `notify` override Bedrock's wildcard, so **never create a pebble named `notify`**. Never send from the apex `example.com`.
2. **Enable Email Routing** on `example.com` and its sending subdomain `notify.example.com`, using Cloudflare's subdomain routing setup. This is the free-plan relay setup; deploy the Worker below.
3. **Verify your address.** Under **Email Routing → Destination Addresses**, add your personal address and click the verification link Cloudflare sends. Then run `bun run admin destination verify me --check-cloudflare` to set the local flag only after checking that exact address. The dashboard checkbox and `destination verified me on` remain manual overrides. The relay accepts only verified destinations and always caps raw MIME at 5 MiB.
4. **REST only (Workers Paid).** In **Compute → Email Service → Email Sending → Onboard Domain**, enter `notify.example.com`. Cloudflare adds the `cf-bounce` MX/SPF, DKIM and `_dmarc` records; wait for "verified". Create an **Email Sending: Edit** API token and store it as `CF_EMAIL_TOKEN`, alongside `CF_ACCOUNT_ID`. REST allows messages to verified destinations up to 25 MiB instead of 5 MiB.

Emailing arbitrary addresses is a per-client opt-in (`allowExternalRecipients`) and needs the REST transport with Cloudflare Workers Paid. The relay fails non-verified recipients permanently with `RELAY_E_RECIPIENT_NOT_ALLOWED` and a verification hint.

## Email relay and inbound replies

1. In **Settings → Inbound email**, click **Create / rotate inbound token**, or call
   the owner-only `createInboundToken` mutation. Copy the raw `brk_` token shown once.
   It grants only `route:POST /api/v1/inbound/email`; browser sessions and client
   tokens cannot ingest mail. Minting another token immediately revokes the old one.
2. Install the standalone Worker dependencies: `cd worker && bun install`.
   Check `wrangler.toml`: `COMMS_URL` defaults to `https://comms.example.com`.
   Run `bunx wrangler secret put COMMS_INBOUND_TOKEN` and paste the token. Never put it
   in `wrangler.toml`. After a rotation, update this secret immediately.
   For outgoing email, generate a long, random relay token (for example with
   `openssl rand -hex 32`), set it with `bunx wrangler secret put COMMS_RELAY_TOKEN`,
   and store the identical value in comms as `COMMS_MAIL_RELAY_TOKEN`.
3. Deploy the Worker with `bunx wrangler deploy` from `worker/` when authorized.
   This is infrastructure, not a Bedrock pebble. `bedrock deploy` only installs the
   root package and does not need Worker dependencies.
   `workers_dev = true` exposes authenticated `POST /send` at
   `https://comms-inbound.<account>.workers.dev`; set that base URL as
   comms's `COMMS_MAIL_RELAY_URL`. Leave the REST credential pair unset to use the relay.
   The `EMAIL` binding in `wrangler.toml` sends mail; unknown routes, methods and
   invalid credentials return an empty 404.
4. Enable **Email Routing** for **`notify.example.com`**, using Cloudflare's subdomain
   setup if needed. Subdomains need **literal recipient rules**, one per client name
   and sender local part, plus `comms@notify.example.com`, all pointing to Worker
   `comms-inbound`. Cloudflare catch-all rules cover only the apex. Enable
   `support_subaddress` so `<client>+<message id>` reaches its literal base rule.
   Run `bun run admin cloudflare sync-routes --check` to inspect the plan, then
   `--apply` when authorized. Keep the mail DNS records; never create a `notify` pebble.
5. Send email with `reply_allowed: true`. Reply-To becomes
   `<client name>+<message id>@notify.example.com` (or `COMMS_MAIL_DOMAIN`). Clients poll
   `GET /api/v1/inbound?cursor=…`; see the feed shape in `docs/agents.md`.

The Worker parses raw MIME with `postal-mime`, forwards SMTP envelope `from`/`to`,
decoded subject/text/optional HTML, threading headers, and base64 raw MIME. It rejects
mail over 5 MiB before parsing, and rejects on a non-2xx response or a processing/network
failure. The pebble caps requests at 24 MiB to allow raw base64 plus decoded content
and JSON escaping; subject is capped at 16 KiB and text/HTML at 5 MiB each.
Only case-insensitive matches to registered destination emails are accepted.
Unknown senders and unmatched mail get `{ accepted: false }` with HTTP 200, so the
Worker does not bounce spam to forged senders. Unmatched mail is not stored.

Plus-addressing is primary: the named client must own the message, still be active,
and have enabled replies on a message with an email delivery. A wrong plus-address
cannot be overridden by threading headers. Without a plus-address, comms can match
bare ULIDs or `<ULID@configured-mail-domain>` in `In-Reply-To`/`References`, addressed
to the client's name or sender local part. Relay mail sets that Message-ID itself,
so ordinary header-only replies can be matched. [Cloudflare's REST response](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/#response)
only documents recipient statuses, not its generated Message-ID (`cf-ray` is a request
trace, not a mail id). Ordinary mail clients usually reference that generated id, so
the header fallback has limited use with REST: keep the Reply-To plus-address intact.

Raw `.eml` files live in the `inbound-raw` Bedrock bucket, linked to the inbound row.
Only the owner can download them over HTTP; client/Worker tokens have no file grants.
Decoded HTML stays in the raw file, while the client feed returns plain text.
Retention purges reply subjects, text and raw files at `bodyDays`, then rows at
`rowDays`, using each reply's own receipt time. Sender matching is an allowlist;
Cloudflare Email Routing remains responsible for mail authentication/spam filtering.

Worker checks run separately: `cd worker && bun run typecheck && bun test`.
Root `bun test` and TypeScript exclude `worker/`; the pebble imports none of its code.

## Discord

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications).
   Under **Installation**, enable **User Install**, with scope `applications.commands`.
   No guild install or server is needed.
2. Under **OAuth2**, add redirect URI `https://comms.example.com/discord/callback`.
   Copy the application id, OAuth2 client secret, bot token and application public key
   into the four server secrets below. Enter each value privately when prompted:

   ```sh
   bedrock secrets set comms DISCORD_BOT_TOKEN --restart
   bedrock secrets set comms DISCORD_CLIENT_ID --restart
   bedrock secrets set comms DISCORD_CLIENT_SECRET --restart
   bedrock secrets set comms DISCORD_PUBLIC_KEY --restart
   ```

3. Deploy comms when authorized, then run `bun run admin discord setup --apply`.
   Discord sends a signed PING to the public interactions endpoint during setup;
   deployment and a matching public key must be ready first. Use
   `bun run admin discord setup --check` to inspect without changing Discord.
4. Invite people from the dashboard **People** page, which also works on a phone.
   Alternatively run `bun run admin destination invite <id> --channels discord`
   (optional `--label <text>` and `--expires 7d`), then send the printed link to
   that person. They click **Connect Discord**. Invites expire after seven days by
   default; list states with `destination invites <id>` and revoke with
   `destination invite-revoke <inviteId>`.
5. Allow Discord for existing clients:
   `bun run admin client update <name> --channels email,poke,ntfy,discord`.
   Set the inviting name with `bun run admin settings --owner-name "Your name"`;
   `--owner-name none` clears it.

Each Discord DM includes an **Acknowledge** button. A click records the acknowledgement,
disables the button and adds an `ack` event for the sending client's inbound feed.
Quiet hours apply like other push channels; low urgency is silent. If Discord
cannot reach a person, the link becomes disconnected. Send a fresh invite with
`bun run admin destination invite <id> --channels discord`; inspect disconnected
links with `bun run admin doctor`. To remove a link yourself, use
`bun run admin destination unlink <id> --channel discord`.

All public Discord and invite URLs use `COMMS_PUBLIC_URL` (default
`https://comms.example.com`). If you override it, configure the corresponding
`/discord/callback` redirect in Discord and deploy at that origin before setup.
The CLI never reads Discord secret values.

## Connecting a pebble

```sh
bedrock connect chrono comms
```

That is the whole registration. Chrono then imports `comms` from `bedrock/comms`; its first
call creates the client with the default channels and limits, which you can change in the
dashboard. If a client named `chrono` exists already, it keeps its id, sender, limits,
history and replies, and its older token stops working. A revoked client stays revoked.
After connecting a new pebble, run `cloudflare sync-routes --check` so replies reach it.

## Registering a client that is not a pebble

Use `bun run admin client register chrono --display Chrono --secret-to chrono`,
or register in the dashboard. Browser sessions mint and receive the raw token once.
Bearer callers must pre-mint an exact-grant token through the daemon and pass its
`tokenId` to `registerClient`/`rotateClientToken`; those calls return `token: null`.
The CLI implements this flow and delivers the raw value to the selected destination.
Set `COMMS_URL` in the client pebble to `https://comms.example.com` as well.

Use `client rotate` to replace a token and `client revoke` to cut off a client.
After registering or revoking, run `cloudflare sync-routes --check`, then `--apply`
when authorized, to keep inbound reply routes aligned with active clients.

## Operating comms as an agent

For WSL or a remote browser that cannot reach the CLI's callback, start with:

```sh
bun run admin login --paste --callback-port 40123
```

Open the printed authorize URL, sign in as a server creator, then paste the final
`http://127.0.0.1:40123/callback?...` URL from the browser into the waiting CLI.
The input is hidden and the state is validated. This URL contains a credential:
keep it out of chat, logs and shell history. A fixed port is optional; omit it for
an automatically selected port. For the ordinary callback flow, use `bun run admin
login`; the CLI also tries `xdg-open` and `wslview`. Complete either flow within five
minutes. Alternatively forward the printed callback port over SSH:
`ssh -L 40123:127.0.0.1:40123 <server>` and run `login --callback-port 40123` there.

The CLI discovers `{ port, domain }` from `~/.bedrock/daemon.json` (read only), uses
`http://bedrock.localhost:<port>` locally, and opens the public Bedrock login page.

Login exchanges the full-access browser credential for a creator-owned deploy token scoped
to `comms` and the `deploy,lifecycle,logs,secrets,status,service-tokens` actions, then revokes
the full-access credential through `DELETE /api/tokens/current`. Only the scoped credential
is saved in `${XDG_CONFIG_HOME:-~/.config}/comms/admin.json`, mode 0600, with daemon and comms
URLs. The ownerless `~/.bedrock/admin-token` cannot mint service tokens.

```sh
bun run admin describe --json
bun run admin status --json
bun run admin doctor --json
bun run admin clients
bun run admin client register chrono --display Chrono --external --channels email,poke --secret-to chrono
bun run admin client update chrono --rate-hour 120 --rate-day 1000
bun run admin client rotate chrono --secret-to chrono
bun run admin client revoke chrono
bun run admin destinations
bun run admin destination set me --email you@example.com --poke on --ntfy on
bun run admin destination verify me --check-cloudflare
bun run admin settings --quiet-start 23:00 --quiet-end 07:30 --quiet-tz Europe/Brussels
bun run admin settings --body-days 90 --row-days 365 --high poke,ntfy --normal poke --low email
bun run admin test me poke
bun run admin inbound-token --wrangler
bun run admin cloudflare sync-routes --check
bun run admin tokens prune
bun run admin ntfy subscription --output /private/path/phone.json
```

`status` combines public health, owner overview, settings, missing channel secrets (names
only) and inbound configuration. `email.transport` is `rest`, `relay` or `null`, with
REST taking precedence only when both REST secrets exist. A complete relay pair
satisfies email configuration without `CF_EMAIL_TOKEN`. Secret checks see names, not
values. `doctor` reports independent `ok`/`warn`/`fail`/`unknown` checks for health,
channel secrets, Worker reachability, literal routes, plus-addressing, destination
verification, inbound configuration, ntfy and Discord (application setup, interactions endpoint and disconnected links). It does no provider writes or sends;
unauthenticated `GET /send` → 404 is the expected Worker reachability probe. It mints
and revokes only its temporary admin credential. Unknown means a check could not be
completed. Worker reachability cannot prove that stored bearer secrets match. `settings` without flags reads
the current values. Destination and settings updates preserve unspecified fields;
`--email none` clears an address, and `client update --no-external` disables external
recipients. `bun run admin help` lists all flags. Other owner functions are available
through `query` and `mutation`, for example:

```sh
bun run admin query messages '{"limit":10}' --json
bun run admin query message '{"id":"<message id>"}' --json
bun run admin mutation retryDelivery '{"id":"<delivery id>"}'
bun run admin mutation cancelDelivery '{"id":"<delivery id>"}'
bun run admin mutation removeDestination '{"id":"old"}'
```

Owner commands mint a temporary pebble token with only their required grants and
revoke it in `finally`, including SIGINT/SIGTERM cleanup. Names include a timestamp.
The daemon drops service-token expiry and has no service-token list endpoint, so
known temporary ids are journaled without raw tokens under
`${XDG_CONFIG_HOME:-~/.config}/comms/temporary-tokens/` (0700 directory, 0600 entries).
`tokens prune` previews entries older than one hour whose local process is no longer
alive; `--apply` revokes them. Pruning excludes client and inbound tokens. A killed
process before journaling, a lost mint response with no id, or an older CLI can
leave an untracked token; the owner must inspect those through Bedrock. Preserve the
journal until revocation succeeds. Read-only commands still mint temporary credentials.

Client and inbound minting commands pre-mint separate route-only tokens and ask
comms to validate and link their ids. Rotation revokes the predecessor in the same
transaction. A definite rejected link revokes the fresh token. If a response is lost,
a read with the fresh client token can confirm linkage; failed reads cannot prove
rollback. An uncertain token is preserved. Results and recovery errors include
`committed: true|false|"unknown"`, `tokenId` and `next_action`. The existing
`inboundTokenConfigured` boolean cannot identify which inbound token is linked;
exact inbound reconciliation needs an owner-only token-id linkage query on the server.
Do not revoke a token that may be linked. After an unknown outcome, have the owner
confirm linkage and rotate with a delivery choice; the raw value is not retained.

Minting requires **exactly one** explicit choice: `--secret-to <pebble>`,
`--wrangler` (inbound only), `--print`, or `--discard`. Raw tokens are printed only
with `--print`, including in JSON. `--discard` explicitly loses the only raw value.
`--secret-to` uses the daemon secrets API with restart; `--secret-name NAME` changes
its default `COMMS_TOKEN` name. A scope denial falls back to local `bedrock secrets
set` via stdin; run it on the target server with local admin access.
`inbound-token --wrangler` passes the value on stdin to `bunx wrangler secret put
COMMS_INBOUND_TOKEN` in `worker/` without deploying code. If delivery fails after
linking, fix destination access, then rotate again. These commands change live secrets
and may restart targets; use only for an authorized operation.

`cloudflare sync-routes` defaults to `--check`, showing missing, repairable, stale
and conflicting literal rules, plus `support_subaddress`. `--apply` enables
plus-addressing, creates/repairs managed rules, and removes stale rules named with
`comms client: ` on the configured mail domain. Other rules are preserved; conflicting
unmanaged rules block apply. A second read verifies the resulting state. Active
client names and sender local parts are deduplicated, and built-in `comms` is included.
Authenticate with `CLOUDFLARE_API_TOKEN`, or current Wrangler OAuth via privately
captured `bunx wrangler auth token --json` (Wrangler refreshes expired OAuth tokens).
It never prints captured credentials or reads Wrangler's token file directly. See
[Wrangler auth](https://developers.cloudflare.com/workers/wrangler/commands/general/#auth-token)
and [Cloudflare routing](https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/).
Set CLI `COMMS_MAIL_DOMAIN` to match the server (required here);
`COMMS_CF_ZONE_ID` is required for route commands.
Destination checks discover the zone's account or use `COMMS_CF_ACCOUNT_ID` /
`CF_ACCOUNT_ID`. Doctor probes `COMMS_MAIL_RELAY_URL` when it is set.
These CLI environment values must match any custom server configuration because the
daemon lists secret names only. `destination verify <id> --check-cloudflare` checks
the exact registered email address before setting the local flag; it re-reads the
destination first, but concurrent edits still need a server-side atomic email guard.

`ntfy subscription --output <new-file>` is the explicit local-secret exception:
the daemon cannot return values, so this command reads
`$BEDROCK_HOME/pebbles/comms/secrets.json` (default `~/.bedrock`) only when invoked.
It writes `{ url, topic }` to a new 0600 file, refuses overwrite, and prints only
its path. Treat the file as a credential. Custom ntfy authentication is separate.
Other diagnostic commands never read that file.

Set `COMMS_ADMIN_TOKEN`, `BEDROCK_API_URL` and/or `COMMS_URL` to override saved values.
Human output is the default. `--json` writes one `{ ok, value }` or
`{ ok: false, error: { code, message, hint } }` envelope to stdout; login's authorize URL
goes to stderr. Exit codes are 0 for success, 1 for an operational error, and 2 for
invalid arguments. Doctor and `discord setup` exit 1 for a failing check; warning/unknown checks remain visible in the report. A sync-routes check exits 0 on a completed plan even when drift exists: inspect `inSync`. `describe --json` and `help --json` return the same structured command catalogue with args, flags, grants, effects and idempotency. No CLI command deploys comms.

## Using comms from another pebble

Read the self-contained [public integration guide](https://comms.example.com/agents.md)
and download [client.ts](https://comms.example.com/client.ts). It includes a Chrono
reminder, reply polling with atomic cursor persistence and duplicate handling, and
all request/response shapes. The helper supports a 15000 ms default timeout and
per-call `{ timeoutMs, signal }`; sends make one attempt. Retain the exact payload
and idempotency key when retrying after an uncertain response. Use detached routes,
services or nontransactional jobs for HTTP; never call comms inside a Bedrock slot.

Client quotas default to 60/hour and 500/day independently of provider limits.
Replying needs an email delivery, `reply_allowed: true`, an enabled literal routing
rule with plus-addressing, the inbound Worker token and a registered destination
sender. Push alone has no email reply path.

## Delivery guarantees

- **At least once.** A delivery is claimed under a lease. If the process dies mid-send, the lease expires and the delivery is sent again. Leases also keep the brief two-process overlap during a release swap safe.
- **Retries.** Transient failures (429, 5xx, timeouts) back off 1 min, 5 min, 30 min, 2 h, 6 h and 12 h, with jitter, then fail after 7 attempts. Permanent errors fail at once.
- **Daily limits.** Hitting Cloudflare's daily quota defers the email until the next UTC midnight. The relay uses `E_DAILY_LIMIT_EXCEEDED`; REST has no dedicated code, so comms detects it from the error text.
- **Quiet hours.** By default, 23:00–07:30 Europe/Brussels. Normal and low urgency Poke/ntfy/Discord deliveries are deferred until the window ends; high urgency goes through, and email is never held. Change this under Settings.
- **Retention.** Every day at 03:30 (server time), comms purges bodies and attachments of messages older than 90 days and deletes rows older than 365 days. Both limits are configurable in settings. Idempotency keys live only as long as their message rows (`rowDays`); deleting a row allows that key to enqueue again.
- **Privacy.** Tokens are never logged. Deployed channels do not log bodies; the `log` channel logs only ids and sizes. In development the `log` channel deliberately prints message content for offline testing.
