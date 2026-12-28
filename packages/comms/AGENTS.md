# comms: notes for agents

Read `README.md` (layout, secrets, guarantees) and `docs/agents.md` (the public API) first.
The Bedrock author guide is `../bedrock/AGENTS.md`.

Rules this codebase keeps:

- **No network I/O inside a slot.** API routes are `detached` and use short `ctx.read`/`ctx.write`
  slots. Providers are called only from `src/dispatcher.ts`, outside any slot.
- **One envelope.** Routes return `{ ok, value }` / `{ ok: false, error: { code, message, hint } }`
  through `guarded` in `src/errors.ts`. Throw `CommsError(code, message, hint, status)`, and make the
  hint say how to fix the problem.
- **Channels** are one file each in `src/channels/`, registered in `src/channels/index.ts`.
  `classify` maps errors to retry / permanent / defer.
- **Tests:** unit tests sit next to the code (`*.test.ts`) and e2e tests are in `test/` (temporary
  dirs, mocked `fetch` via `createCommsPebble({ fetch, env })`). Never touch `~/.bedrock`, and never
  call real Cloudflare or Poke.
- **Schema changes:** edit `src/schema.ts`, run `bedrock db generate`, and commit `migrations/`.
  Never edit an applied migration.
- **Privacy:** never log message bodies or tokens at info level.
- **Scope:** do not add channels or features beyond the plan without asking. Do not deploy or push
  without the owner's go-ahead.

Before you commit, run `bun run verify` (typecheck, tests, `bedrock db check`, worker typecheck
and tests; ends with `VERIFY PASS` or `VERIFY FAIL: <steps>`). WSL disk fsync can be slow
(~100 ms), so SQLite-backed tests take seconds each; verify uses a 60 s per-test timeout.
A timeout under plain `bun test` is usually that, not a bug. This package is part of the Bedrock
workspace; `worker/` installs its own dependencies. This repository is public: never add a real
domain, account or zone id, address or topic.

## Operating comms as an agent

Use [README operator instructions](README.md#operating-comms-as-an-agent) for login,
recovery, credentials and Cloudflare setup. WSL/remote browsers can use
`bun run admin login --paste --callback-port 40123`; paste the final callback URL
into the waiting CLI, never chat or shell history. The ownerless local admin token
cannot mint service tokens. Do not operate the live server without authorization.

```sh
bun run admin describe --json
bun run admin status --json
bun run admin doctor --json
bun run admin client register chrono --display Chrono --secret-to chrono
bun run admin client rotate chrono --secret-to chrono
bun run admin client revoke chrono
bun run admin cloudflare sync-routes --check
bun run admin destination verify me --check-cloudflare
bun run admin destination set me --ntfy on
bun run admin discord setup --check
bun run admin discord setup --apply
bun run admin destination invite me --channels discord --expires 7d
bun run admin destination invites me
bun run admin destination invite-revoke <inviteId>
bun run admin destination unlink me --channel discord
bun run admin settings --owner-name "Your name"
bun run admin settings --quiet-start 23:00 --quiet-end 07:30 --quiet-tz Europe/Brussels
bun run admin inbound-token --wrangler
bun run admin tokens prune
```

`describe --json` and `help --json` list every argument, flag, grant, effect,
idempotency rule and exit code (0 success, 1 operational failure, 2 invalid args).
`COMMS_ADMIN_TOKEN`, `BEDROCK_API_URL` and `COMMS_URL` override private saved config.
Minting needs exactly one of `--secret-to`, `--wrangler` (inbound), `--print`, or
`--discard`. Raw values are hidden unless `--print` is explicit. Secret delivery
can restart a target or change a Worker secret; route sync changes Cloudflare only
with `--apply`. Register/revoke print a route-sync next step. Preview first.

Temporary admin tokens have timestamped names, signal cleanup and a private id
journal. Bedrock ignores service-token expiry and cannot list service tokens;
`tokens prune --apply` cleans eligible journaled leftovers only. Lost mint responses
can leave untracked ids. Never revoke a token that might be linked: inspect
`committed` and `next_action` in recovery errors. An inbound configuration boolean
cannot confirm an exact token id. Preserve uncertain tokens for owner reconciliation.

`ntfy subscription --output <new-file>` explicitly reads local secret values from
`$BEDROCK_HOME/pebbles/comms/secrets.json` and creates a private 0600 subscription
file. This is the only authorized local-secret-read path; diagnostic commands use
secret names only. Never print its topic or URL. Tests must use a temporary
`BEDROCK_HOME`, injected fetch/spawn/capture and signal handlers.

Keep this file for repository rules and operator shortcuts, README for humans and
operations, and `docs/agents.md` (public `/agents.md`) for the self-contained client
contract. Public integration links must be absolute and accessible without login.
