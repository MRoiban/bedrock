# Errors, issue reports, metrics, telemetry and alerts

Part of the [author guide](../AGENTS.md).

## Error tracking

Error capture is **on by default, minimal by default**. Browser `createClient()`
adds `error` and `unhandledrejection` listeners, removed by `client.close()`.
Resource-load failures without an exception/message are skipped. Node and bearer
clients do not install browser listeners; cross-origin clients do not report the
host page to another pebble. The page release comes from existing navigation
Server-Timing / release headers, so a stale tab uses its own release's maps.

`createClient({ errors: false })` disables capture. Opt in to console errors or
Bedrock HTTP 5xx capture with `errors: { console: true, fetch: true }`; this does
not patch global fetch. `errors.beforeSend(event)` can return a filtered event or
null; its output is allowlisted and scrubbed again. `client.captureException(e)`
is explicit opt-in capture. `bedrock/react` exports an optional `ErrorBoundary`
with `{ client, fallback, children }`; wrapping a subtree opts in to handled
React errors. No automatic component/DOM context or web-vitals instrumentation
is installed. Vitals remain a pebble-level opt-in integration, not an error
payload. The tiny native protocol is not Sentry-compatible.

The client caps capture at **20 events per fixed UTC minute**, a 20-event memory
queue, at most five events per batch, and a two-second timer. It deduplicates
Error objects per client and global events across clients. Hidden/pagehide flush
uses sendBeacon with keepalive fetch fallback. Normal sends use same-origin
cookies for admission, no bearer/custom headers, and a five-second timeout.
429 pauses until Retry-After (bounded to one hour); transport failures drop the
batch. There is no persistent queue or durable-delivery promise.

`POST /_bedrock/errors` is intercepted by the daemon **before any wake**, even
for idle/stopped pebbles. Matching Origin and the retained release's access
policy are required; anonymous public-pebble reports are untrusted. Cookies and
authorization are discarded after admission and never enter storage. Missing
retained policy fails closed to creators. Only JSON/text/plain versioned
`{ v: 1, events: [...] }` is accepted: 1–5 events, 48 KiB per streamed body,
16 KiB per event, 20 bounded frames, no compression. Body reads have a
five-second deadline and 16 global admission slots. Browser-supplied runtime
and mapped-frame flags are ignored. Oversized/malformed requests return 413/400;
unsupported encodings/content types return 415. Capacity returns 429 with
Retry-After. Per pebble/fixed minute the total is **120 events**, of which
browsers can consume at most 90, reserving 30 for server crashes. The daemon's
queue including its in-flight batch is 1 MiB/256 events; browser admissions
stop at 768 KiB/192 events. Drops are exposed, never recursively reported.

Unexpected query/mutation/route (including detached), job, application socket,
service and startup throws are reported over child IPC before conversion to
responses/wrapped errors. A BedrockError with status below 500 is an expected
client failure and is excluded. Bun already provides original server TS stacks.
The child deduplicates Error objects and caps IPC reports at 120/minute.
Telemetry does not change transaction outcomes or process termination behavior.

The M1 telemetry Worker also owns `$BEDROCK_HOME/errors.sqlite`, a separate
physical file so error data cannot consume the 512 MiB telemetry budget. It stays
on the home disk, not the pebble data disk. **All error data, including issue
state, is disposable and excluded from backups.** No runtime dependency is added.
The global logical payload ceiling is **1 GiB** with conservative JSON/row
charges. A 480 MiB SQLite page ceiling, nonwaiting locks, disabled page spills,
and truncate checkpoints before/after each event independently keep DB + WAL
below 1 GiB. Physical exhaustion drops ingestion and retries after a minute;
serving does not wait. Logical pressure evicts oldest samples in bounded passes.

Payload visibility expires after **14 days**; daily issue/release counts and
digest transitions after **90 days**. A bounded sweeper runs on writes, reads
and every minute (physical deletion may lag a large expiry backlog). At most
20 samples are admitted per issue/release/UTC day, even after eviction; noise
keeps counts only. Issue/fingerprint metadata is capped at 10,000 fingerprints.
Browser fingerprints (including merged aliases) are limited to 1,000 per pebble
and 8,000 globally, reserving at least 2,000 slots for server fingerprints.
Existing groups keep counting at these limits; new groups drop with
`browser_issue_budget` or `issue_budget` counters. After 90 days without activity,
issues and their fingerprints, merge aliases, samples, counts and transitions are
reclaimed in bounded passes before admission. Resolved/ignored state is kept for
issues with recent activity. Retry deduplication covers the most
recent 20,000 event IDs. List pages contain at most 100 issues; detail returns
20 newest retained samples; count results are capped at 1,000 rows. Missing
history is not zero occurrences.

Fingerprint v1 hashes runtime + exception type + up to five nearest mapped app
frames (relative path, mapped function or anonymous, positive original line),
excluding dependencies and Bedrock wrappers. Messages, columns and release IDs
are not fingerprint inputs. No fuzzy line-shift merging is promised. With no
mapped app evidence, same-type errors share an empty-frame group; `missing_maps`
remains visible rather than inventing original frames. Browser symbolication uses
a 64 MiB byte-accounted LRU of private parsed/indexed maps and deduplicates exact
positions per batch. Each batch allows 100 ms of symbolication, 8 MiB of map/
manifest input, and 256 distinct positions (manifests also cap at 1 MiB).
Maps exceeding cache capacity or remaining work fall back to visibly unmapped
frames; repeated or out-of-range frames cannot monopolize the telemetry Worker.
Extension-only stacks
use a quarantine namespace; ResizeObserver loop errors use a count-only noise
namespace. Neither emits digest transitions. Coarse browser family and a bot
boolean are the only user-agent derivatives; bots remain tagged, not trusted.

Both client and daemon scrub emails, IP literals, URLs' origins/credentials/query
strings/fragments, bearer/JWT/token patterns and credential assignments with
quoted or unquoted keys/values (including password/passwd, secret, token,
api_key/api-key, authorization, cookie/set-cookie, session and bearer).
Quoted values are redacted in full, including spaces and escaped quotes;
unquoted credential values conservatively redact through the next comma,
closing brace or newline, including authorization/cookie spaces and semicolons. The Worker
also scrubs known pebble secrets (at least four characters where available),
including mapped frames. The Worker reads current secrets per batch/query even
without a child, retains known values through rotations, and fails closed if
secrets cannot be read; reads reapply known secrets to text fields. Bodies, request
headers, cookies/auth, user/session IDs, raw user agents and arbitrary rejection
objects are never collected. Free-form error text can still contain private
application values: use beforeSend or avoid putting them in exceptions.

```sh
bedrock errors notes --json
bedrock errors show notes <issue> --json
bedrock errors resolve notes <issue> --json
bedrock errors ignore notes <issue> --json
bedrock errors merge notes <source-issue> <target-issue> --yes --json
```

These commands accept --url/--token; list accepts --cursor. API equivalents are
GET `/api/pebbles/:name/errors[/:issue]?cursor=<number>` and POST
`/api/pebbles/:name/errors/:issue/resolve|ignore`; merge uses
`/api/pebbles/:name/errors/:issue/merge?confirm=true&target=<id>`.
Reads require scoped **logs** or **monitor**; changes require **lifecycle**
(or **monitor** for resolve/ignore), all restricted by pebble globs. Detail and changes return `NOT_FOUND` when the issue does not
belong to that pebble; merge requires both issues in the same pebble.
Browser collection grants no issue-read permission. Resolve and
ignore are idempotent; merge keeps fingerprint aliases and daily counts and
caps merged samples at 20/day/release. A recurrence reopens a resolved issue;
ignored issues keep counting without reopening. Merge requires --yes; resolve/ignore need no confirmation.

For M2, `telemetry.errors.onIssue(callback)` exposes committed new-issue and
regression transitions with `{ id, pebble, issue, kind, time, delivery: "digest" }`.
Durable catch-up is GET `/api/pebbles/:name/errors/transitions?after=<id>`
(scoped logs, 100 rows/page, 90 days), using the last returned ID as the cursor.
Callbacks are best effort; M2 should persist its cursor and use catch-up across
restarts. Error transitions are digest inputs, never page requests.

### Issue reports

An issue is a bug report that a person or an agent writes about one pebble. It is
separate from grouped runtime errors (`bedrock errors`), which Bedrock collects by
itself, and from alert incidents (`bedrock alerts`), which page. An issue pages
nobody and starts nothing.

```sh
# File what you observed; keep a guess about the cause in --hypothesis.
bedrock issues create notes \
  --title 'Saving an empty note fails' \
  --description 'POST add with an empty body returns HTTP 500. Expected a validation error. Seen on release r12; repeats every time.' \
  --hypothesis 'The body check runs after the insert.' --json

bedrock issues --json                    # open issues across every pebble you may see
bedrock issues notes --state all --json  # one pebble; --state open (default), fixed or all
bedrock issues show 12 --json            # description and hypothesis
bedrock issues fix 12 --json             # once the fix is live
```

Send at most 256 KiB of UTF-8 JSON. Keep the title to one line. The limits after
trimming are 200 UTF-16 code units for the title, 20,000 for the description and
10,000 for the optional hypothesis.

`create` returns the issue plus `created` if you can read reports. Filing an identical open issue again returns
the existing one with `created: false`, so retry freely. A hypothesis is unconfirmed:
check it before acting on it. Never put secrets or personal data in a report; Bedrock
stores the text as written. If a fixed bug returns, file a new issue.

The same over HTTP, with a deploy token:

```sh
curl https://bedrock.example.com/api/pebbles/notes/issues -H "Authorization: Bearer $BEDROCK_TOKEN" \
  --json '{"title":"Saving an empty note fails","description":"Returns HTTP 500.","hypothesis":"The body check runs after the insert."}'
curl 'https://bedrock.example.com/api/issues?pebble=notes&state=open' -H "Authorization: Bearer $BEDROCK_TOKEN"
```

A token scoped to **monitor** for the right pebbles can do all of this. The **logs**
action allows reading reports. **lifecycle** allows filing and fixing them. Without
read access, writes return only `id`, `pebble`, `state` and, on filing, `created`.
See [the reference](../../../docs/reference.md#issue-reports) for storage and retry behavior.

### Custom metrics

Declare opt-in metrics with `metric.counter`, `metric.gauge` and `metric.timing`
from `bedrock` in `definePebble({ metrics })`. Timing accepts `ms` (default) or
`s`; counter/gauge units are optional free text (max 16 characters). Each metric
has optional label (64 characters), description (200), source (`server` by
default, or `client`) and up to two literal label dimensions with 1–16 distinct
values each. Names match `^[a-z][a-z0-9_]{0,47}$`; dimension keys/values match
`^[a-z0-9][a-z0-9_.-]{0,31}$`. Declare at most 16 metrics.

```ts
import { definePebble, metric, query, type FunctionContext } from "bedrock";
const metrics = {
  exports: metric.counter({ unit: "exports" }),
  first_open: metric.timing({ source: "client", labels: { page: ["home", "editor"] } }),
};
export default definePebble({ name: "notes", metrics,
  queries: { count: query((ctx: FunctionContext<{}, typeof metrics>) => {
    ctx.metrics.exports.add();
    return 1;
  }) },
});
```

All server contexts expose metrics: counters use `add(n = 1)`, gauges `set(v)`,
timings `record(v)`, followed by the declared label object where present.
Wrong names, methods, labels or non-finite values throw `INVALID_METRIC`.
Reports aggregate in memory and flush once per second over IPC; no SQLite work
or waiting occurs in the call. Bind context types explicitly with
`FunctionContext<ServiceValues, typeof metrics>`,
`DetachedContext<ServiceValues, typeof metrics>` or `ServiceContext<typeof metrics>`
for strict names/methods/label literals. Factories cannot infer sibling fields;
unannotated contexts provide dynamic handles validated at runtime.

In the browser, `createClient<typeof pebble>()` infers only client declarations:
`client.metrics.first_open.record(250, { page: "home" })`. Browser measurements
are opt-in; no automatic page latency/vitals. Invalid calls drop with one warning.
Batches send after 50 samples or 5 seconds, pagehide uses beacon, 429 pauses for
Retry-After, and failed reports drop. Bearer/non-browser/cross-origin clients do
not send. Undeclared samples are rejected by the daemon; the client warns once.
The daemon admits reports using Origin and live/retained access policy, discards
credentials and never wakes an idle pebble; dev needs no retained release.
POST bodies are version 1, at most 16 KiB/50 samples. Browser clamps are timing
0–600 s, counter 1–100 and finite gauge ±1e12; 600 samples/pebble/fixed minute,
then 429. Only metrics with the matching server/client source are accepted.

```sh
bedrock metrics notes --custom --since 1h --step 1m --json
bedrock metrics notes --custom first_open
```

GET `/api/pebbles/:name/custom-metrics` takes `since|from|to`, `step=1m|1h|1d`,
optional `metric`, `limit` and `cursor`. Scoped `status` and `monitor` actions can
read matching pebble globs. Responses describe definitions (including source,
version, first/last-seen and current), rows, cursor, range, coverage and drops.
Timing p50/p95 are seconds bucket ranges, not exact estimates. Status JSON adds
`custom_metrics: { count, last_seen }` per pebble.

Custom counter sum/count, gauge count/sum/min/max/last/last_at and timing
hist/count/sum_s/max_s roll up to UTC 1m/7d, 1h/90d, 1d/365d. Changing kind,
effective unit, label schema or source starts a new version; label/description edits
update presentation. The 32 MiB custom budget includes declarations; the
per-pebble cap is 8 MiB. Oldest custom rows evict first with counters. Physical
pressure reclaims custom minutes with raw data and custom hour/day history
before ordinary metric history. Unreferenced definitions expire after 365 days.
Delete purges custom history; backups exclude it. Metrics are disposable and
lossy: store business-critical numbers in your own schema. No custom alerts in v1.

### Daemon telemetry

No pebble instrumentation or configuration is required. `bedrock status --json`
adds per-pebble current in-flight/open sockets, rolling 5 min RED, latest cgroup
resources/lifecycle, coverage and drop counters. Idle pebbles stay asleep.

```sh
bedrock metrics notes --since 1h --step 1m --json
bedrock logs notes --search 'timeout OR "connection reset"' --since 1h --json
bedrock logs notes --follow
```

Metrics use UTC `1m|1h|1d` rollups (7/90/365 days). Headers-ready and body or
WebSocket lifetime histograms separate success/failure; p95 is a bucket range
in seconds, `upper:null` means above 10 s, and no samples means null. 5xx and
transport/body failures count once; 4xx/429 and client aborts are separate.
Traffic classes are ordinary, stream (SSE/NDJSON/stream responses), websocket
and control. WebSockets also report handshakes; completion is connection close.
Resource samples every 15 s reuse Linux cgroups (memory/swap, CPU and OOM deltas),
including deploy overlap; unsupported/idle/unreadable values are explicit nulls
in status and do not create stored resource rows. Stopped children show nulls
immediately, even if a recent sample remains in history. CPU 100%
means one core. Lifecycle includes spawn/ready/exit/crash, retry, idle/wake,
hibernate, stop and deploy/retire.

The daemon's Worker owns `$BEDROCK_HOME/observability.sqlite`; it stays on the
home filesystem across `dataDir` moves and is excluded from backups. Writes
batch every second or 256 records in a bounded queue and never hold up serving.
Status drains the queue once for all visible pebbles. The Worker merges all
traffic classes over the same five-minute range and returns compact summaries.
The telemetry WAL can span batches. Leave it alongside the database. A truncating
checkpoint runs before a batch when the WAL reaches 2 MiB on standard 4 KiB
pages. An external reader that blocks a required checkpoint can cause drops.
Byte budgets apply before time retention: total 512 MiB, logs 224, custom 32, events 64,
metrics/resources 160, lifecycle 32. Metrics reserve 4/32/96/22/6 MiB for
status/raw resources/minute/hour/day tiers; oldest rows within the affected tier
are evicted with counters. Empty traffic classes and empty histogram buckets
are omitted on disk; public metric fields stay unchanged. The physical DB cap
remains 248 MiB so even a full-DB WAL transaction fits within 512 MiB; physical
pressure reclaims raw records, then minute/hour/day history, then status last. Logs retain 7 d;
request/lifecycle events 90 d. Coverage and drops may shorten any history;
missing telemetry is unknown, never zero traffic. Runtime drops are scoped to
the daemon boot, with snapshots from previous boots reported separately.

stdout/stderr go to SQLite FTS5, capped at 16 KiB/line, 50 lines/s and
128 KiB/s/pebble; drops/truncations are counted. Secret values (at least eight
characters, including JSON escapes) are scrubbed before enqueueing and again in
the Worker. Avoid logging private data yourself. Unknown request paths collapse
every segment; diagnostic events capture no queries, headers, bodies, IPs or
identity. Every failure/slow request plus 1% successes is eligible, capped at
10 events/s/pebble independently of unsampled RED.

Existing rotated pebble logs remain read-only legacy files. Plain logs and
follow include their bounded tail; JSON/search only covers SQLite history.
Follow subscribes before reading history and reconciles a stable acceptance
watermark, avoiding initialization gaps/duplicates. Live initialization buffering
is bounded to 1 MiB; overflow closes the follower. Follow remains best effort
and may show a line whose later storage batch fails. Cloudflared keeps its existing rotated file. Disk/storage failure drops
telemetry with one notice per outage and retries once a minute; a failed Worker
restarts automatically. A burst of reads can time out independently while
ingestion continues. Delete purges the pebble's telemetry asynchronously, with
bounded retries for transient cleanup errors.

JSON metrics/log search use the Bedrock envelope with `rows`, opaque `cursor`,
requested `range`, retained `coverage`, writer intervals and drops. Use
`--cursor <returned-cursor>` / `--limit 1..1000`, `--since <positive s|m|h|d>`
(up to 365d). Follow (`-f`/`--follow`) cannot combine with search/since/cursor;
JSON follow retains the single string stream with coverage/drop metadata on close. Creator API equivalents:
GET `/api/pebbles/:name/metrics|resources|lifecycle` require scoped `status`;
`/events|logs` require `logs`, always restricted by pebble glob. Parameters are
`since`, epoch-ms `from`/`to`, `step`, `cursor`, `limit`; logs add FTS5 `q` and
`format=json`. Bad ranges/search return `INVALID_ARGS`; outages return
`TELEMETRY_UNAVAILABLE`/`DISK_FULL`. Status reports unknown data when unavailable.

### Readiness and alerting

`/_bedrock/health` stays liveness. The daemon probes readiness through IPC every
30 s (2 concurrent, 2 s deadline): migrations applied, SQLite schema readable and
all declared services started. Diagnostic reads fail immediately on SQLite lock
contention, restoring the application timeout afterwards. States are starting/ready/degraded/failed/idle/
stopped. Three failed probes open a check; two successes recover it. Readiness
in `bedrock status --json` carries observation time; stale observations are
unknown/starting. Idle means available on demand: probes never wake it or reset
idle timers. A child swap during a probe keeps the registered pebble as
starting/unknown; deletion cleanup requires registry removal. Hibernated children
remain running. This checks local resources, not external dependencies or
application correctness.

Jobs emit scheduled/started/succeeded/failed/skipped/interrupted events; the
daemon keeps next expected occurrences even if the child scheduler dies. Five
minutes start grace, ten minutes runtime budget (including queue wait), no
killing/catch-up. Each overdue occurrence is checked from the previous deadline
before advancing, so an earlier success cannot hide a subsequent miss. Each sweep
commits at most 256 evidence/gap steps globally, oldest deadline first. Indexed
range lookups identify missing spans without walking every minute of an empty
backlog; dense evidence continues in later sweeps/restarts with persisted cursors.
No old window is discarded. A restart gap is one incident per job; unfinished
starts become interrupted. History is newest 1,000 events via `bedrock jobs history <pebble>
--json`, with 30 days/100,000 events global retention. Success means commit or
detached handler completion, not exactly-once external side effects.

Critical job selection is host administration, not a new pebble option:
`alerts.criticalJobs: { notes: ["prune"] }` in daemon config (none by default).
Four page rules: configured cloudflared process absent, desired-running pebble
unready for 2 min/crash loop, critical job failure/deadline, configured backup age
>2 intervals. Backup config is reloaded each sweep; setup/interval edits/removal
apply without restart. Ordinary job errors/skips and other noise enter digests.
A webhook submission outage >10 min creates a local incident/stderr notice; independent
external monitoring is needed because delivery cannot page through itself.

Use `bedrock alerts [ls] --json`, `alerts silence <fingerprint> --for 2h --json`,
and `alerts test --json`. `alerts setup [--webhook <url>] --json` reads the
bearer secret from stdin/hidden prompt into BEDROCK_HOME/alerts-secret (0600);
default URL is https://comms.<domain>/api/v1/messages. Restart after alert config edits.
Webhook hosts in this daemon's <pebble>.<domain> namespace use its loopback proxy,
retaining Host/path, normal access rules and idle wake-up without cloudflared.
External webhook URLs remain generic.
The durable generic webhook uses comms-shaped JSON, Authorization Bearer,
Idempotency-Key and payload idempotency_key. Receivers must dedupe; 2xx means
accepted, not provider delivered. Initial ntfy (no Poke), ntfy+email after 15 min unresolved,
then reminders at most every 6 h. Critical incident transitions/escalations use
high urgency and bypass quiet hours in Bedrock and comms. Non-critical push
(including normal-urgency tests) waits during 23:00–07:30 Brussels; low-urgency
weekly Monday 08:00 server-local email digest, daily only while unresolved.
Already-stored payloads keep their original urgency. Transitions submit in stored
order per incident across retries/restarts; recovery waits for opening acceptance.

Incidents use stable [host,pebble,rule,job] fingerprints, 30 s grouping, one outbox
row per opening/resolution, expiring silences, and tunnel inhibition of child
readiness messages. Unrelated backup/job alerts remain eligible. The Worker keeps
alerts.sqlite separate from disposable telemetry; 64 MiB page budget, 1,000
pending transitions, retries to 6 h, no pending eviction. Storage failure leaves
serving independent. A full outbox rolls back the new transition until a later
sweep. Terminal job events retain a durable pending-evaluation marker until
incident/outbox evaluation commits, retried in order across saturation/restart.
Retention runs before admission and independently during delivery; byte pressure
reclaims accepted/suppressed history, unreferenced resolved incidents and evaluated
job history to reserve 4 MiB for pending work. Pending transitions/evaluations,
unfinished starts, and events scheduled at or beyond the current job deadline
cursor are never evicted by retention or byte pressure. Active evidence may
outlive history age/count limits until its consumers advance. Disposable histories
expire after at most 365 days; alert state/credentials
are excluded from existing daemon DB backups. Alert and job history APIs accept unscoped creator tokens or scoped **monitor**
with the filtering above. Outbox metadata requires an unscoped or `*`-scoped token;
scoped status only reveals matching readiness.

Unauthenticated https://bedrock.<domain>/healthz returns exactly 200 and
bedrock-health-v1 plus newline, or 503, fixed text <32 bytes, no-store, no names.
An outside prober must require status/body, disable redirects/cache and bound the
body; configure a Cloudflare cache bypass. Registry viability is all it proves;
whole-host/network failures need an off-box watcher. See
[the reference](../../../docs/reference.md#readiness-jobs-and-alerts) for exact APIs,
retention, retry, silence, quiet-hours and submission semantics.
