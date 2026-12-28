# Host operations, deploys and backups

Part of the [author guide](../AGENTS.md).

## Host operations and backups

`install.sh`/`install.ps1` run `bun link` in `packages/bedrock` (the `bedrock`
bin and `link:bedrock`) and `packages/ui` (`link:@bedrock/ui`); `self-update`
repeats both and `new` registers any that are missing. Ensure Bun's bin
directory is on PATH. `bedrock version` (also `bedrock --version`) prints local
package/checkout identity, platform, architecture and Bun version; `--json`
exposes version, commit, branch, dirty, platform, arch and bun. Git fields are null
outside a checkout.

Bare `bedrock`, `bedrock help`, `bedrock --help` and `bedrock -h` show the grouped
command overview (exit 0). Every command/subcommand accepts `--help`/`-h` anywhere
before `--`, without performing actions. `bedrock help <command> [<sub>]` shows
usage, arguments, options, examples and guide links; `bedrock help env` explains
environment settings and `bedrock help exit-codes` explains process results.
JSON overview help returns `{ ok: true, command: "help", commands, topics,
globalFlags, remoteFlags }` with the visible command tree. Command help retains
`{ ok: true, command, usage, description }`, adding summary, args, flags,
subcommands, examples and docs; `command` is the path and `usage` a synopsis string.
Default-command help includes `defaultSubcommand` and describes the default
form's arguments and options, such as `bedrock errors [ls] <pebble>`.

Use `--flag value`, `--flag=value` or a declared short alias (`logs -f`). `--`
ends options: later words are literal arguments. Prefix abbreviations, repeated
flags, missing/extra arguments and invalid choices fail with a usage hint.
A value flag accepts single-dash words (`--name -agent`), but needs `=` for a
value starting with `--` or matching a declared flag. Flags may precede subcommands.
An incomplete subcommand falls back to the default form when it accepts all
words: `errors show` lists the pebble `show`; `errors show notes 42` inspects issue 42.
Typos in commands, subcommands, flags and choices suggest corrected command lines;
guesses are never executed and secret flag values are redacted. Text errors use
`CODE: message`, an optional “Did you mean …?” block, then `Hint: ...` on stderr.
JSON errors preserve `code`, `message`, `hint` and optional `data.suggestions`.
Daemon name suggestions include `data.unknown` and only authorized candidates
(pebbles, jobs, error issues or backup timestamps); the CLI renders them as commands.
Repairs target the rejected argument, preserving command words and other flag
values. Redaction covers secrets starting with `-`; messages omit inline option
values. Synonym typos such as `jobs lsit` suggest `jobs ls`; mixed ties omit
destructive commands. Unknown flags never suggest help: `logs -n` suggests
`--limit`, and `rm -f notes` suggests `rm notes --yes` with a deletion warning.
Unauthorized/public responses never gain suggestions; empty suggestions omit data.
Exit codes: 0 success/discovery, 1 command failure, 2 usage error
(`UNKNOWN_COMMAND`, `INVALID_ARGS`, `CONFIRM_REQUIRED`), 130 prompt cancellation
(`CANCELLED`). `bedrock test` uses 1 for failed checks/flakes and 2 for setup failure.
Text lists preserve complete identifiers (including token IDs and backup timestamps),
using vertical `KEY: value` rows when the terminal is too narrow. Empty `ls`
prints a next step; populated output includes release provenance and public routes.
`status` summarizes readiness, URL, memory, last-five-minute requests, failure rate,
p95 header latency ranges and backup age; missing observations say `unknown`.
`whoami` focuses on the daemon URL, build and identity. `alerts` includes active
silences and delivery pending/oldest, outbox states and last failure (or explicit
unknown when scope omits delivery). Text strips terminal controls from supplied
content; JSON is unchanged. Skipped/unverified tunnel checks use `!`. Doctor
prints repair hints only for warnings and failures. Invalid daemon `--port`
(0–65535), metrics/logs `--limit` (1–1000) or `--since` (positive integer
s/m/h/d up to 365d) fails with command-local usage before connecting or starting.

Text output uses tables, confirmations and useful `Next:` hints; colour requires
a TTY without `NO_COLOR` (even an empty value disables it). Scripts should use
`--json`: existing result shapes stay unchanged (one value; doctor returns an array).
Destructive actions such as `bedrock rm notes --yes` require confirmation.
Invalid pebble names fail with `INVALID_PEBBLE_NAME`.

Install completion, then reload the shell configuration:

- Bash: `bedrock completion bash >> ~/.bashrc`.
- Zsh: add `source <(bedrock completion zsh)` after `compinit` in `~/.zshrc`.
- Fish: create `~/.config/fish/completions/`, then run `bedrock completion fish > ~/.config/fish/completions/bedrock.fish`.
- PowerShell: create `$PROFILE` if absent, then `bedrock completion powershell >> $PROFILE`.
Completion includes commands, flags, choices and local daemon pebble names
(with a 500 ms budget; static completion works without the daemon).
Shell insertion quotes candidates as literal words, including shell metacharacters.

```sh
# Home server (after checkout/install.sh):
bedrock setup
bedrock setup --status --json
bedrock setup google       # redo a step; then setup to restart and verify
# Unattended alternative (Cloudflare token discovers zone/account):
bedrock setup --yes --json --domain example.com --creator you@example.com \
  --api-token TOKEN --google-client-id ID.apps.googleusercontent.com \
  --google-client-secret SECRET --dir /mnt/backup/bedrock --skip-sign-in
# Laptop:
bedrock login example.com
bedrock new notes && cd notes
bedrock dev
bedrock deploy             # prints/opens URL; --no-open disables opening
bedrock whoami
bedrock status --json
bedrock self-update        # local clean checkout: git pull --ff-only, bun install --frozen-lockfile, bun link, service restart
bedrock self-update --remote # logged-in daemon: update, restart, poll new boot/commit (120 s)
bedrock backup run
bedrock backup ls notes --json
bedrock backup restore notes --at 2026-10-06T03:00:00.000Z --yes
bedrock data move /data/bedrock  # daemon stopped: copy+verify pebble data/logs, set dataDir
bedrock doctor --json
bedrock token ls --json
bedrock pebble-token create notes --name agent --permissions query:list --as you@example.com --json
bedrock pebble-token revoke notes <id> --as you@example.com --yes --json
bedrock session create notes --ttl 15m --as you@example.com --json
bedrock logout
```

The daemon runs all pebbles on private localhost ports, proxies hostnames, enforces
access/Origin and supervises crashes. Crash recovery uses jittered exponential
backoff for the first four failures, then retries indefinitely every 4.5–5 minutes
with status `crashed`; a healthy retry becomes `running`. Ten minutes of uptime
resets the failure streak. Explicit stop/deletion/shutdown cancel retries;
replacement activation supersedes them. Boot restores crashed pebbles too.
Status/list API and CLI JSON include `next_retry_at` (Unix milliseconds or null)
and `memory: { resident, swapped, hibernated_at }`. The byte counts come from
cgroup `memory.current` (including cache/kernel memory) and `memory.swap.current`;
`hibernated_at` is Unix milliseconds, cleared by proxied activity. All three are
null without a supported live child cgroup. Hibernated pebbles stay `running`.
Linux gives each child a generous `memory.high` runaway throttle of at least
1 GiB or one quarter of host RAM, whichever is larger, with no hard memory limit.
Linux children get a best-effort `oom_score_adj` increase of 500 over the daemon,
capped at 1000, to prefer killing a pebble under memory pressure. `$BEDROCK_HOME` defaults to `~/.bedrock`.
To keep code on a fast disk and pebble data on a large one, set `dataDir` in
config.json (`bedrock setup identity --data-dir /data/bedrock` on a fresh
install): each pebble's `data/` (BEDROCK_DATA, ctx.dataDir) and `logs/` then live
under `<dataDir>/pebbles/<name>/`. Move existing data with the daemon stopped:
`bedrock data move <dir>` copies, verifies every file by SHA-256, switches
`dataDir`, and keeps the old copy for you to delete. The daemon refuses to start
when `<dataDir>/pebbles` is missing (an unmounted disk). Pebbles that need large
caches or browser profiles should keep them under ctx.dataDir so they follow it.
Only Bun and `cloudflared` need installing (OS service managers are built in).
Setup defaults to Cloudflare browser authorization and a locally managed tunnel:
origin certificate, credentials and ingress YAML live under cloudflared/ in
BEDROCK_HOME. API-token setup uses a remote tunnel and saves only its run token
mode 0600. API tokens are transient. Both modes share wildcard ingress and DNS.
setup.json records completed/deferred steps; setup resumes failures. Every wizard
prompt has a flag. Non-TTY, --yes and --json never prompt; missing flag errors list
required choices. Use --skip-google, --skip-backups, --skip-sign-in to defer optional
setup, --install-cloudflared to authorize OS packages and --enable-linger on Linux.
R2 uses --r2-bucket, --r2-access-key-id, --r2-secret-access-key and --r2-account
(optional when an API token can discover it). Google setup opens console guidance;
verify opens the dashboard and polls creator sign-in. Public pebbles need no Google. Google
redirect URI: `https://auth.<domain>/callback`. Restart the daemon after tunnel
setup. Services use launchd on macOS (user login) and systemd user on Linux
(`loginctl enable-linger "$USER"` for boot without login). Linux units use
`OOMPolicy=continue` so one child OOM kill does not stop the whole cloud, plus
`Delegate=yes` and `DelegateSubgroup=supervisor` for per-child memory accounting. Service
install writes the current unit; daemon CLI startup and local/remote self-update
refresh an installed matching-home unit's OOM and delegation settings and reload systemd when
changed. Windows 11 uses a
per-user Scheduled Task that starts at login and runs while the user is logged in.
Install with install.ps1; --install-cloudflared uses WinGet. Windows private files
use owner/SYSTEM NTFS ACLs. Device names such as con, nul, com1, and lpt1 cannot
be used as pebble or bucket names on Windows.

Remote CLI credentials live in XDG_CONFIG_HOME/bedrock/credentials.json or
~/.config/bedrock/credentials.json, mode 0600. Precedence: explicit flags, env
BEDROCK_URL/BEDROCK_TOKEN, reachable local daemon, saved remote credentials.
A local daemon that denies the token permission to list pebbles still counts as reachable.
`bedrock login <domain>` on the server explains how to use the local admin token
with `pebble-token create --as` or `session create --as`. For browser login tokens,
run login on the computer with the browser: its callback listens on 127.0.0.1.
Remote operational commands accept `--url`/`--token`. Backup setup is server-local;
run it on the home server. R2 setup prompts for the secret when omitted, or accepts
`--r2-secret-access-key`. Credentials are in `$BEDROCK_HOME/backup-credentials`,
mode 0600, separate from non-secret `config.json`. No R2 request is made by setup.

Backups run on daemon startup when due, then check each minute. Defaults:
intervalMinutes=60, keep=24 (the newest 24 snapshots are kept; older ones are
pruned). Configure setup with `--interval-minutes 60 --keep 24`, or edit `config.backup`:

```json
{ "type": "fs", "directory": "/mnt/external/bedrock", "intervalMinutes": 60, "keep": 24 }
```

R2 config uses `type: "r2", account, bucket` plus the same scheduling/retention
fields. The endpoint is `https://<account>.r2.cloudflarestorage.com`.
Native S3 listing is used when available; Bun 1.2 uses a dependency-free
SigV4 ListObjectsV2 fallback. Built-in targets implement async
`{ put, get, exists, list, delete }` (put accepts bytes or a Bun file) using
Bun.S3Client or filesystem; no Litestream/restic. The target directory should be
outside BEDROCK_HOME, on another disk for disk-failure protection.

Object layout:

```text
pebbles/<name>/db/<filename timestamp>.sqlite.gz
pebbles/<name>/files/<SHA-256>
pebbles/<name>/manifests/<filename timestamp>.json
daemon/db/<filename timestamp>.sqlite.gz
daemon/manifests/<filename timestamp>.json
```

Filename timestamps replace ISO time colons with hyphens; manifest timestamps
and backup restore --at remain ISO. Existing manifests retain their stored keys.
SQLite is snapshotted consistently with VACUUM INTO while live, then gzipped.
Snapshot SQLite work, hashing and compression run in a Bun Worker thread, keeping
the daemon's HTTP proxy responsive. Database hashing/compression stream through
files staged beside the database; disk uploads copy the gzip file and R2 streams
it with bounded multipart buffering. The DB checksum covers uncompressed SQLite
bytes. Worker failures remove staging files and fail the backup; daemon shutdown
cancels active snapshots.
Files use metadata SHA-256 and upload only if absent. Manifest contains timestamp,
db key/checksum, file id→SHA-256, package version and migration name/hash list.
Manifests publish last. Retention keeps the newest `keep` snapshots (default 24)
and collects blobs unreferenced by retained manifests. Failed uploads may leave
orphans until the next successful pruning pass. A concurrent file deletion may
fail a live snapshot. Failures are isolated per pebble, including during
deploys. The next full retry is due within five minutes or one interval.
Changing the destination resets recorded successes. Capture checks descendant
names and verifies existing content before reuse. A release without backup
metadata must start once before backup. Repair unreadable manifests before
pruning. Use an intact snapshot's exact timestamp for recovery.

Configure plain directory trees with
`definePebble({ backup: { directories: ["workspaces"], exclude: ["**/node_modules/**"] }, ... })`.
Roots are relative to dataDir; no absolute/dot-segment/backslash paths, overlapping
roots or reserved db.sqlite/files/uploads. Symlinks/special files are skipped;
empty directories and file modes/mtimes are recorded. Directory SHA-256 blobs
share the per-pebble files namespace, work with disk/R2, and are kept by retention
GC while any retained manifest references them. Restore verifies size/checksum
and recreates the trees in the staged data directory. Snapshots are best effort:
files may change independently during a walk, with no quiesce or consistency
across files; a concurrent deletion can fail the snapshot. The hash covers the
bytes actually read. Old manifests without directories remain restorable.

`backup run [pebble]` also snapshots the daemon identity DB. `backup run` backs up
all registered pebbles and records full success for scheduling. Doctor checks the
oldest latest backup across identity and registered pebbles, warning after 2× the
interval or if any has never succeeded. Restore requires `--yes`, stops the
pebble, verifies DB SHA-256/integrity and every file against manifest/DB metadata,
stages a data directory beside the old one, renames the old one to
`data.before-restore-<timestamp>-<suffix>`, and starts the currently selected
release. Retained old data is not automatically removed. The two directory
renames run while stopped; a host crash between them requires selecting the
preserved directory manually. A `data.restore-pending` marker guards the gap. Restore can reapply current-code migrations; choose
compatible code before restoring an older schema. Releases, config and credentials
are not included in snapshots. Daemon DB recovery requires an offline procedure;
there is no live daemon identity restore command.

If the data directory is missing, restore installs the verified snapshot directly
and returns `previous: null`. A pre-existing recovery marker stops restore before
the pebble is stopped. Inspect the preserved directory and resolve the interruption
before retrying. `RESTORE_START_FAILED` means the data has already been replaced.
The error includes the snapshot timestamp and previous path. A previously running
or idle pebble retries startup under supervision. An interrupted swap with a missing
database marks the pebble crashed and suspends retries until manual recovery.

Publication advances backup freshness even when retention fails. Backup state records
`phase: "prune"` and Doctor reports that publication succeeded but pruning failed. Repair the target before the next
scheduled interval. An explicit backup still runs immediately. Unchanged large
directory files are verified without a staging copy. Changed files may require a
second read, and the uploaded bytes determine the published checksum.

Status reports boot-time `{ version, commit, branch, dirty, platform, arch, bun }`,
`instanceId` (new per daemon boot), and `features`: sockets, services,
directory-backups, chunked-uploads, chunked-uploads-cancel. Human status prints this beside the daemon URL;
JSON includes all fields. Deploy checks sockets/services in the pebble
and directory backups before archiving/upload; absent features mean an old daemon.
Doctor warns on a local daemon missing sockets/services.

Remote self-update requires an installed service and a clean source checkout;
pebble bearer tokens are rejected by the daemon's deploy-token authorization.
POST returns `{ from, to, updated, output }` with redacted Git/Bun output and
schedules a restart after a two-second response-flush delay. Concurrent requests
are refused until restart. Windows launches the delayed PowerShell restart via CIM
Win32_Process.Create, outside the Scheduled Task tree reaped by taskkill /T;
macOS/Linux use a detached Bun helper. Startup restores running/restarting pebbles,
leaving idle ones asleep and stopped ones stopped. A failed install/restart may leave an advanced Git
checkout. Older daemons need one server-local update before this endpoint exists.

Missing secret unsets, deploy/service-token revocations and pebble deletion remain
idempotent; secrets can still be staged before deploy. Alert silences still accept
arbitrary fingerprints for unscoped callers; scoped callers must use a visible
incident and retain the existing indistinguishable forbidden response otherwise.

Daemon API (Bearer creator deploy token): GET `/api/pebbles`, GET `/api/status`,
POST `/api/self-update`;
POST `/api/deploy?name=<name>` (tar.gz); POST `/api/pebbles/<name>/start|stop|restart|rollback`
(`?force=true` for rollback); GET `/api/pebbles/<name>/logs?follow=true`;
DELETE `/api/pebbles/<name>?confirm=true`; GET/POST `/api/tokens`,
DELETE `/api/tokens/<hash>|current`; GET `/api/jobs/<pebble>`;
POST `/api/jobs/<pebble>?job=<name>`; POST `/api/backup/run?name=<optional-pebble>`;
GET `/api/backup/ls?name=<pebble>`;
POST `/api/backup/restore?name=<pebble>&at=<optional-exact-timestamp>&confirm=true`.

Low-level tests can import `startPebble` from `bedrock/server`, call
`startPebble({ dir, dataDir: temporaryDirectory, port: 0 })`, and use
`{ server, pebble, db, execute, jobs, stop }`. `execute(kind, name, args, request)`
returns value/read/write sets. `startDaemon({ home: temporaryHome })` comes from
`bedrock/daemon`. Always use temporary BEDROCK_HOME/dataDir/credential paths in tests.

### Operational safeguards

- Deploy preserves a compatible standalone `bun.lock` after removing host-owned
  dependencies. Workspace and legacy locks may require fresh resolution.
  `.bedrock-install.json` records host provenance, Bun and the resolved lock hash.
  First-party imports still follow the host checkout. Daemon and child verify
  the IPC protocol. Restart the daemon after updating the host. A failed
  self-update tries to restore and reinstall the previous revision only when
  the checkout is still clean and unchanged since the fast-forward.
- During boot, requests and lifecycle actions join pending startup. Stop cancels
  stale launches. Shutdown closes scheduler admission before stopping services.
  Data relocation requires exclusive ownership of the home and checks the source
  again before switching. Remove abandoned staging directories only after inspection.
- A successful save still reports refresh errors through the subscription.
  A later equal value clears the error. The SDK disregards older HTTP refreshes
  after socket delivery and shares one retry budget across transports.
- Agent concurrency must be a whole number from 1 to 16. Timed-out RPC children
  are retired. Provider streams buffer up to 8 MiB. On Windows, process-tree
  termination is best effort. A CLI helper can survive if its parent exits first.
- Alert setup pairs the bearer with its destination. Restart after changing
  receivers. Planned downtime resets expected job deadlines. Impossible cron
  schedules have no expected occurrence. A restarted alert Worker preserves
  known active runs. Gauge catch-up is limited to 60 seconds per observation,
  with omitted seconds counted as `gauge_seconds`. Stream classification transfers
  up to the last minute of pre-header occupancy. Error batches commit together.
