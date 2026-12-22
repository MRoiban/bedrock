# Bedrock

One home server for your small projects, called **pebbles**. Bun runs each pebble
in its own process; SQLite and files stay on your disk. Google login, live queries,
uploads, jobs, application WebSockets, long-lived services, backups, and a Cloudflare Tunnel come built in.

Read [ARCHITECTURE.md](ARCHITECTURE.md) for the principles,
[docs/reference.md](docs/reference.md) for implementation detail, and
[the author API reference](packages/bedrock/AGENTS.md) when building a pebble.
Creators are trusted: separate processes provide no OS sandbox. Access policies,
signed identity, and Origin checks protect against end users and the internet.

## Getting started

Use a domain whose DNS is managed by Cloudflare. On your home server:

```sh
git clone https://github.com/MRoiban/bedrock.git ~/.bedrock/src && ~/.bedrock/src/install.sh
bedrock setup
```

On Windows 11, use PowerShell (Git and Bun >= 1.2 must be installed):

```powershell
git clone https://github.com/MRoiban/bedrock.git "$env:USERPROFILE\.bedrock\src"
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.bedrock\src\install.ps1"
bedrock setup
```

Pass `-InstallBun` to the installer to install Bun if it is missing. Add
`%USERPROFILE%\.bun\bin` to your user PATH and open a new terminal if needed.
Windows hosting uses a per-user Scheduled Task that starts at login, restarts
after failure, and runs while you are logged in. It needs no administrator rights
or Developer Mode. Keep the computer awake when serving pebbles. Use
`bedrock service status` to inspect it and `bedrock service uninstall` to remove it.
`setup --install-cloudflared` uses WinGet on Windows; alternatively install
`Cloudflare.cloudflared` yourself and restart your terminal before setup.
Keep Bedrock's home and private credentials on NTFS; Windows uses owner/SYSTEM
access controls instead of POSIX file modes. Windows 11's built-in `tar.exe`
handles deployment archives.

The installer checks Bun ≥ 1.2, installs the checkout and puts `bedrock` in Bun's
bin directory. Use Bun ≥ 1.2.3 on development and daemon hosts for
[HTTP routing](https://bun.com/blog/bun-v1.2.3). Add `~/.bun/bin` to PATH if
needed. Setup walks through Cloudflare
browser authorization, your domain and creator email, Google sign-in, backups,
and automatic startup. It finishes by checking the server and your creator login.
Google and backups can be deferred; public pebbles work without Google.

For Google consent, choose **External** and publish the app via
**Audience → Publish app → In production**, so friends can sign in. Bedrock requests
only `openid`, `email`, and `profile`; no Google scope verification is needed.
Testing with listed test users is an alternative for development. Google also
[allows basic identity scopes without test-user listing](https://developers.google.com/identity/protocols/oauth2/production-readiness/overview),
but check a non-test account before sharing. After creator sign-in, open a pebble
with `access: "users"` in a private window and sign in with an account absent from
your test-user list. `bedrock doctor` cannot detect Google publishing status or
verify that another account can sign in.

Install the CLI on your laptop with the same checkout installer, then:

```sh
bedrock login example.com
bedrock new my-app && cd my-app
bedrock dev
bedrock deploy
```

`new` defaults to the React notes starter. It installs dependencies, generates
migrations, and creates the first Git commit. Open `http://my-app.localhost:3000`;
dev offers an email-picker login without Google credentials. Edit `pebble.ts` or
`web/app.tsx`, then stop dev with Ctrl-C and deploy. Deploy prints and opens
`https://my-app.example.com`. The React starter permits anyone signed in with
Google; use `access: "creators"` to limit it to server creators.

Use `bedrock new hello --template minimal` for a public HTML starter, or
`bedrock init hello` to scaffold in the current empty directory. Source installs
use `link:` dependencies for the workspace packages, so pebble copies and git
worktrees install anywhere. The daemon replaces these first-party dependencies
with its own installed packages on deployment. Commit `migrations/*.sql`; there is no `meta/`. Run `bedrock db check` before committing.

Setup saves its checklist in `$BEDROCK_HOME/setup.json`. Rerun `bedrock setup`
to resume after a failure. Use `bedrock setup --status`, or redo a single step:
`bedrock setup google`, `bedrock setup backups`, `bedrock setup identity`.
Configuration changes invalidate service/verification; identity changes also
invalidate tunnel configuration. Rerun the full setup to apply those changes.

Run `bedrock` for the command overview or `bedrock help <command> [<sub>]` for
options and examples. Every command accepts `-h`/`--help` before `--`, without
performing actions. `bedrock help env` and `bedrock help exit-codes` cover settings
and results; `bedrock version` reports the local CLI build. Typos suggest corrected
commands without running them. Use `--json` for scripts; text output uses tables
and confirmations, with colour only on a TTY without `NO_COLOR`.
`bedrock completion bash|zsh|fish|powershell` prints a completion script;
see [CLI usage](docs/reference.md#cli-usage) for shell installation, argument grammar,
JSON help shapes and exit codes.

## Non-interactive setup (agents)

Every prompt has a flag. With redirected stdin, `--yes`, or `--json`, setup never
prompts. Missing choices produce a `BedrockError` listing the missing flags before
setup changes anything. For an unattended server, use an API token with Zone: Read,
DNS: Edit and Cloudflare Tunnel: Edit permissions. The default browser-login tunnel
mode cannot run unattended: fresh unattended setup requires `--api-token` or
`CLOUDFLARE_API_TOKEN`. Account and zone IDs are discovered. The minimal flag set is
`--domain <domain> --creator <email> --api-token <token> --skip-google --skip-backups`;
Google credentials, backups, port and other options can be added as below:

```sh
CLOUDFLARE_API_TOKEN=YOUR_TOKEN bedrock setup --yes --json \
  --domain example.com --creator you@example.com --port 3000 \
  --google-client-id YOUR_ID.apps.googleusercontent.com \
  --google-client-secret YOUR_SECRET --dir /mnt/backup/bedrock --skip-sign-in
bedrock setup --status --json
bedrock setup verify  # complete creator browser sign-in later
```

Choose `--skip-google` and/or `--skip-backups` to defer them. R2 flags are
`--r2-bucket`, `--r2-access-key-id`, `--r2-secret-access-key`, and optionally
`--r2-account`; the account is discovered when an API token is available.
`--install-cloudflared` authorizes package installation (Homebrew on macOS,
Cloudflare's Debian/Ubuntu repository on Linux, WinGet on Windows 11). Other Linux distributions should
install the [official package](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/) first.
`--enable-linger` authorizes Linux startup without login. `--skip-sign-in` defers
only the final browser check; doctor still runs.

## Updating a remote server

After `bedrock login <domain>`, run:

```sh
bedrock status
bedrock self-update --remote
bedrock self-update --remote --json  # machine-readable result and redacted Git/Bun output
```

Status reports the daemon's boot-time package version, checkout commit/branch and
dirty state, platform/architecture, Bun version, and supported features. Git fields
are null for installations outside a checkout. `bedrock --version` reports the
local CLI's identity. Deploy refuses unsupported sockets, services, or directory
backups before uploading, with an update hint. Doctor warns
when the local daemon does not advertise sockets/services.

Remote update requires a creator deploy token, an installed daemon service, and a
clean source checkout. It runs `git pull --ff-only`, `bun install` and `bun link`
on the server, returns `{ from, to, updated, output }`, then schedules service restart after a
two-second response-flush delay. The CLI polls for the new daemon boot and target
commit for up to 120 seconds. Running/restarting pebbles are restored on startup;
stopped pebbles stay stopped. An already-current checkout is also restarted.
Untracked files count as dirty. Divergent Git history must be resolved on the
server. If dependency installation or restart fails, Git may already have advanced;
inspect the server checkout and service logs before retrying.

Windows uses a CIM-created PowerShell helper outside the Scheduled Task's process
tree, so the existing `taskkill /T` restart cannot kill its own helper. macOS/Linux
use a detached Bun helper calling launchctl/systemctl. Windows restart has unit
coverage with fake launchers; it still needs validation on a real Windows host.
An older daemon without this endpoint must first be updated on the server via a
relayed `bedrock self-update` command; remote update cannot bootstrap itself.

`bedrock self-update` updates the local checkout and restarts an installed service.
Keep the checkout in place.

## Jobs and live queries

Use Drizzle for job and route writes. With an `items` table whose `expiresAt`
column stores epoch milliseconds, a cleanup job looks like:

```ts
import { job, lt } from "bedrock";

// Inside definePebble({ schema: { items }, sync: true, ... }):
jobs: {
  prune: job("0 3 * * *", ctx => {
    ctx.db.delete(items).where(lt(items.expiresAt, Date.now())).run();
  }),
},
```

Writes through `ctx.db` in jobs, mutations, and custom routes are tracked
and notify live queries automatically after commit. `invalidate()` is only
needed for raw SQL via `$client` or writes outside bedrock; notify external
writes from a mutation, job, or route. Prefer registered Drizzle table objects
(`ctx.invalidate([items])`); SQL names (`ctx.invalidate(["items"])`) also work.
See the [author reference](packages/bedrock/guide/database.md#live-queries-and-explicit-invalidation)
for the raw SQL escape hatch.

## Application hosts

```ts
import { socket, service } from "bedrock";
// Inside definePebble:
services: { host: service({ start(ctx) { return { ready: true }; }, stop(value) {} }) },
sockets: { "/api/host": socket({ message(ws, data, ctx) { ws.send(data); } }) },
```

Non-exclusive services start before health/readiness; services stop in reverse
actual-start order within a bounded drain window. Use `exclusive: true` for a
port, browser profile or upstream sync: it starts after the previous child exits,
with a short gap while HTTP and sockets keep the zero-downtime swap. Handlers
access `ctx.services`; detached `ctx.read`/`ctx.write`
keep long-lived work outside database transactions. Application sockets use the
pebble access policy and optional `socket:/api/host` token grants.

Add `backup: { directories: ["workspaces"], exclude: ["**/node_modules/**"] }`
to preserve plain data trees through the disk/R2 backup commands. Snapshots are
best effort while live; symlinks are skipped. In-memory sessions do not survive
a deployment. Editors can veto stale-tab reload indefinitely with
`createClient({ beforeReload: () => !dirty })`. See [the author guide](packages/bedrock/guide/sockets-and-services.md#application-sockets-and-long-lived-services)
for lifecycle, browser connections and typed contexts.

## Operations

Deployed pebbles inherit only an allow-listed host environment plus pebble secrets
and reserved Bedrock values. Supply bot tokens and other credentials through
`bedrock secrets`, never the daemon/service environment. `bedrock dev` inherits
your full shell environment.

```sh
bedrock whoami
bedrock status
bedrock logs hello -f
bedrock jobs ls hello --json
bedrock jobs run hello prune
bedrock backup run hello
bedrock backup ls hello --json
bedrock backup restore hello --at 2026-10-06T03:00:00.000Z --yes
bedrock rollback hello
```

Backups run in the daemon (default every 60 minutes). They use consistent SQLite
`VACUUM INTO`, gzip, SHA-256 file deduplication, and manifests. Retention keeps the
newest 24 snapshots and prunes older ones; unreferenced file blobs are collected. Adjust with `bedrock backup setup` flags `--interval-minutes` and `--keep` (how many
snapshots to keep), or the `backup` section of `$BEDROCK_HOME/config.json`.

Restore stops the pebble, verifies the database and every file, swaps its data
directory, keeps `data.before-restore-<timestamp>-<suffix>`, then starts the current
code (which applies any newer migrations). Rollback refuses code missing already
applied migrations; `--force` overrides that guard. To recover an older schema,
stop the pebble, select compatible code with a forced rollback, then restore its
matching snapshot. Do not treat code rollback as database rollback.

`$BEDROCK_HOME` defaults to `~/.bedrock`. To put pebble data and logs on another
disk, stop the daemon and run `bedrock data move /data/bedrock` (it verifies the
copy, sets `dataDir` and keeps the old copy). Protect that directory and back up your
source code/configuration separately: data snapshots include pebble DBs/files and
the daemon DB, but exclude releases, OAuth settings, and credential files. Daemon
DB recovery is an offline operation; the pebble restore command does not replace
identity state. See the author reference for the backup object layout.

## Repository checks

```sh
bun install
bun run typecheck
bun test
```

Tests use temporary data directories and mocked Cloudflare services; they do not
contact real R2 or install a host service.
