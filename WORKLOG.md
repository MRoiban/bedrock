# Work log

## Now (checked 2026-11-08)
Goal: built-in observability, alerting, `bedrock test`, a monitoring pebble and an off-box watcher, per `docs/design/observability/DESIGN.md` (owner decisions there are binding). M0–M5 are built, reviewed (Rottweiler budget spent on both the core and M5) and live.

- **Bedrock:** PR https://github.com/MRoiban/bedrock/pull/8 (`feat/observability`); merge into `main` requested by the owner 2026-11-09. Live daemon runs from `~/.bedrock/src`; deploy steps are in Claude's memory, DB copies are `~/.bedrock/bedrock.sqlite.pre-<sha>`.
- **Alerts:** webhook to comms client `bedrock-monitor` (https://comms.mc2.onl/api/v1/messages). Openings, resolutions and tests go to ntfy; escalation (15 min) to ntfy+email; digests to email. Never Poke (owner, 2026-11-08).
- **Monitor pebble:** `monitor` at https://monitor.mc2.onl, `access: creators`, source = public fork `MRoiban/bedrock-monitor` branch `pebble` (one squashed commit; local clone `/data/playground/bedrock-monitor`, old history only at local ref `backup/pebble-pre-squash`). Secret `MONITOR_TOKEN` = scoped token `monitor-pebble` (`*` / monitor). Archive to private `MRoiban/Lich` is off until `MONITOR_ARCHIVE_ENABLED=1` and `MONITOR_ARCHIVE_GITHUB_TOKEN` are set.
- **Off-box prober:** fork `master` (worktree `/data/playground/bedrock-monitor-prober`, branch `prober`). GitHub Actions every 5 min → journal in `status/`, issue + ntfy (comms' topic, secret `NTFY_TOPIC_URL`) after 3 failing slots, Pages at https://www.roiban.xyz/bedrock-monitor/, also served at https://mc2.onl by Cloudflare Worker `bedrock-status` (`prober/status-worker`). Outage drill passed 2026-11-07.

## CLI UX (2026-11-09)
Branch `feat/cli-ux` (one commit). The owner asked 2026-11-09 for it and PR #8 to be merged into `main` without further review. Deployed live the same day; DB copy `bedrock.sqlite.pre-692e68a`, previous live commit `ef97cb8`. Design + research: `docs/design/cli/DESIGN.md`. Shape: registry `src/cli/commands.ts` is the single source for help, parsing (`args.ts`), suggestions (`src/suggest.ts`, git-weighted), completion and the docs drift test; `index.ts` parses then calls one `Handler` per command; text output in `format.ts`; daemon name suggestions in `src/daemon/suggestions.ts` (permission-gated).
- Rottweiler (3 rounds, budget spent) found only suggestion-replay edge cases (secret values after misspelled secret flags, `--json` placement around `--`, `errors --cursor N resolve`); all fixed with tests. Secret redaction in replays deliberately over-redacts: any non-`--` word after a secret-looking flag.
- Adding a command or flag = edit `commands.ts` first; the handler only checks cross-flag rules with `usageError`. `commands.test.ts` fails if a visible command is missing from reference.md or AGENTS.md.
- Full suite at the squash: 839 pass; failing only the 2 known socket backpressure tests and 2 slow-disk timeouts (storage 90 MB chunking, telemetry 8-day) that also fail alone on base `f2a2932`.
- Not verified for real: zsh and PowerShell completion (shells not installed), prompt cancellation exit 130 in a PTY.

## Golem in @bedrock/ui (2026-11-09)
Owner decision 2026-11-08 (golem docs/design.md §7): pebbles get Golem's motion with no code changes. Branch `feat/golem`, built from the Golem repo's session (MRoiban/golem). `@bedrock/ui` exports Golem's 18 motion-enabled controls by name over Onyx's (Golem CI type-checks them as drop-ins), calls `configureAnima` with `/_bedrock/anima/<golem version>/` (src/golem.ts), and appends Golem's anima-slots.css + styles.css (no `--onyx-*` definitions, so no theme change). The pebble child serves that path from its installed `@mroiban/golem/runtime/` (src/runtime/anima.ts), version-checked so a cached runtime never meets a newer page. Verified: Typewriter unchanged under `bedrock dev` (21 buttons + tabs drawn, editor pixel-identical apart from a render-time label); chrono, cloudly, discord-reader, netflix-code typecheck unchanged. Upgrading Golem = new release URL in packages/ui/package.json + `bun install` + `bun run build:css`.
- Golem's runtime path needs the Golem *release* tarball (its `runtime/` folder); a pebble with Golem from a git checkout has no runtime and stays plain Onyx.

## Custom metrics (2026-11-27)
Owner asked for pebble-defined monitors; decisions (binding, in `docs/design/observability/10-custom-metrics.md`): every pebble may use it (two-pebbles rule waived, recorded in ARCHITECTURE.md), Bedrock draws all UI, no alerting on custom metrics in v1. Branch `feat/custom-metrics` (feature commit + a session-link fix), rebased on `b6318ec` (PR #10, Golem). Live since 2026-11-27: daemon `de32270`, DB copies `bedrock.sqlite.pre-16d751d` / `.pre-de32270`, previous live commit `b6318ec`. Monitor fork branch `pebble` (`cd27d0e`…`71841b5`, view + dogfood `first_open` timing) deployed; not pushed.
- Shape: `metric.counter/gauge/timing` in `definePebble({ metrics })`; server reports via ctx (aggregated child IPC), browser via typed `client.metrics.*` → daemon-intercepted `POST /_bedrock/metrics` (no wake; declarations from live child or `.bedrock-idle.json`). The browser has no declarations: it checks shape locally and warns once when the 202 `accepted` count is short (a GET discovery endpoint was removed in review as extra surface).
- Server ctx is only loosely typed unless annotated (`FunctionContext<Services, typeof metrics>` etc.); factories can't infer a sibling config field, same limitation as services.
- Storage: record kind `custom`, versioned by kind+unit+label schema+source; 32 MiB custom (logs 256→224 MiB), 8 MiB per pebble.
- Monitor timing charts use bucket positions, not a linear axis: one overflow sample otherwise flattens every band.
- Verified live with headless Chromium: session link → monitor → `first_open` POST 202 → row in `bedrock metrics monitor --custom` and drawn in the monitor's detail page.
- A `cond ? {…} : {}` field inside `definePebble({...})` widens the whole inferred config to `PebbleConfig` (it silently untyped the monitor's `typeof config`, hiding `client.metrics`). Use a spread: `jobs: { ...(cond && {…}) }`.
- Session links never worked in a real browser before `de32270`: the confirm page's `Referrer-Policy: no-referrer` made Chromium send `Origin: null` on its POST. Agents can now sign in headlessly: `bedrock session create <pebble> --as <creator email>` → open the URL → click the form button.
- Near the 248 MiB physical cap (live `observability.sqlite` sits at ~240 MiB), the first custom batch can be dropped as `physical_budget`; the next one reclaims and lands (checked on a copy).
- First real pebble: Babel (`/data/playground/babel-ui` master `276b75b` terminal 1.1.2 stats, `a22462a` metrics), deployed 2026-11-27: `open`/`open_phase` (client), `workspace_hydrate`, `server_call` (area×outcome), `terminals`, `scrollback` (server). Findings: (1) 16 values per label is tight — Babel's call areas needed 19, three fold into `other`; candidate: raise to 32. (2) Bedrock's public source types need `DOM.AsyncIterable` in a pebble's tsconfig `lib`. (3) Minute aggregates can't correlate phases to one open; by design (no unbounded labels).
- Babel deploys with `bun run cloud deploy --name babel --yes`, which needs `$XDG_CONFIG_HOME/bedrock/credentials.json` (`bedrock login`); this host has none. Worked: mint `bedrock token create --pebbles babel --actions deploy,status,lifecycle`, write it to a temp XDG dir, deploy, `bedrock token revoke <id>`. Terminal 1.1.2 can't go through the Hut (npm `@xterm/*` deps don't compile from an installed archive); it ships built-in with the server deploy.

## Open
- Waiting on owner: boot-herd proposal (health grace or staggered starts — on a cold HDD, `newspaper-nightly` misses the 15 s health gate after daemon restarts and needs a manual restart); confirm the drill's ntfy push and issue email arrived.
- Not yet observed: a real ntfy push from a Bedrock incident since the Poke→ntfy switch.
- Follow-ups, pre-existing and outside M5: requests during `supervisor.restore()` get 503 instead of joining the pebble's startup (restore is serial); a stop issued while restore is starting a pebble is undone when startup completes; daemon writes ~10 MiB/min while `observability.sqlite` stays tiny (telemetry write amplification, unmeasured); an undelivered "opened" page whose incident already resolved should become one "was down N min" note, not a late page + resolved pair.
- Accepted risk: the monitor's DB+WAL can exceed its 64 MiB cap under a pinned reader (only avoidable by pausing all writes); Bedrock's own WAL backstop bounds it.

## Undo notes
- Apex DNS: to give mc2.onl back from the Worker, delete the Worker custom domain and recreate CNAME `mc2.onl → example.com`, proxied, comment "Created during Cloudflare Rules deployment process for Instagram". The `/insta` redirect rule runs before the Worker and was untouched.

## Gotchas
- Never `git add -A` here: untracked `reports/` and `research_notes/` get committed (happened twice; `research_notes/` was stripped from history with filter-branch, backup ref `backup/observability-pre-filter`). filter-branch checkout deletes such files from disk — restore them from the backup ref.
- Run tests with `TMPDIR=/dev/shm`: `/tmp` is a small tmpfs and causes bogus ENOSPC.
- Known full-suite failures, not regressions: the two real-daemon socket backpressure tests (fail on `main` too) and "standalone react installs…", which times out at 30 s under load and passes alone with `--timeout 90000`.
- No working IPv6 on this host: curl to `*.mc2.onl` intermittently returns 000. Use `curl -4` before blaming a deploy.
- Wrangler OAuth here can deploy Workers but has no DNS or routes scope; zone DNS edits go through the tunnel cert's token (`~/.bedrock/cloudflared/cert.pem`, base64 JSON apiToken/zoneID). Never print it.
- Bedrock rejects every `BEDROCK_*` secret name ("reserved"); pebble secrets need another prefix.
- Agent-written GitHub Actions SHA pins can be fabricated (2 of 4 were). Resolve each with `gh api repos/<o>/<r>/commits/<sha>`; the fork has `check-workflow.py --remote` for this.
- In the fork, `pebble` is both a branch and a directory: use `refs/heads/pebble`, or git commands fail as ambiguous and a grep over them silently checks nothing.
- Comms routes explicit `channels` intersected with the client's allowed channels; `channels: null` falls back to urgency routing, which includes Poke. Always pass explicit channels from Bedrock.
- Pilot pebbles (comms, typewriter, babel) live under `~/.bedrock/pebbles/`; pebble data is under `/data/bedrock/pebbles/<name>/data/` (config `dataDir`).
- The monitor's visual lab needs a clean restart between scenario reruns: the stale scenario leaves its source API stopped.
- `pkill -f` can match its own shell; kill by exact PID.

## History
Detailed per-step log up to 2026-11-08 is in this file's git history (`git log -p WORKLOG.md`); outcomes are in PR #8 and the commit messages.
