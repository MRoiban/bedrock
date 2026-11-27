# Custom metrics (design, binding)

Pebbles declare their own metrics; Bedrock collects, rolls up, budgets, expires,
serves and draws them. The pebble supplies only the declaration and the values.

## Owner decisions (2026-11-27)
- Every pebble is expected to use this; the two-pebbles rule (ARCHITECTURE.md §3)
  is waived by owner decision. `metrics` joins the concept budget in §6.
- Bedrock draws the UI from the declaration. Pebbles never ship UI into the monitor.
- First-page-open latency and similar browser measures stay opt-in (consistent
  with "no web-vitals by default").
- No alerting on custom metrics in v1.

## Declaration (`pebble.ts`)

```ts
import { definePebble, metric } from "bedrock";
export default definePebble({
  name: "notes",
  metrics: {
    first_open: metric.timing({ label: "First page open", unit: "ms", source: "client",
                                labels: { page: ["home", "editor"] } }),
    exports:    metric.counter({ label: "PDF exports", unit: "exports" }),
    queue:      metric.gauge({ label: "Pending syncs", unit: "items" }),
  },
});
```

- Three kinds, all mergeable without raw samples:
  - `counter`: `add(n = 1)`; stores `sum`, `count`.
  - `gauge`: `set(v)`; stores `count, sum, min, max, last, last_at`.
  - `timing`: `record(v)`; `unit` is `"ms"` (default) or `"s"`; converted to
    seconds and observed in the existing 15-bucket histogram
    (`.005 … 10, +Inf` s); stores `hist, count, sum_s, max_s`.
- Options: `label?` (≤64 chars, default = name), `description?` (≤200),
  `unit?` (counter/gauge: free text ≤16 chars), `labels?`, `source?`
  (`"server"` default, or `"client"`).
- Names `^[a-z][a-z0-9_]{0,47}$`. Label keys and values
  `^[a-z0-9][a-z0-9_.-]{0,31}$`. At most 16 metrics per pebble, 2 label keys per
  metric, 16 values per key. Every label value must be declared: no free-form
  dimensions, so cardinality is bounded (≤256 series per metric) and no personal
  data can enter. Invalid declarations fail `definePebble` with `INVALID_METRIC`.
- Reporting: a `server` metric is only accepted from the pebble process; a
  `client` metric only from the browser endpoint. Readers see the source.

## Reporting

- **Server:** `ctx.metrics.<name>.add|set|record(value, labels?)` wherever `ctx`
  exists (query, mutation, route, detached, job, socket, service). Also a
  module-level `metrics` handle for code without `ctx` if the runtime already has
  a pattern for that; otherwise ctx only. Undeclared metric/label values or a
  wrong method throw `BedrockError("INVALID_METRIC", …, hint)` — a programmer
  error the author sees in dev. Non-finite values throw too. Calls never touch
  SQLite and never wait. The child aggregates per metric/series and flushes over
  the existing IPC channel at most once per second; IPC loss drops with counters.
- **Browser:** typed `client.metrics.<name>.record|add|set(value, labels?)` from
  `bedrock/client` (inferred from the pebble type like queries). Invalid calls are
  ignored in production builds and `console.warn` once. Batched: ≤50 samples or
  5 s, `sendBeacon` on pagehide, same transport rules as error capture.
- **Daemon endpoint `POST /_bedrock/metrics`:** intercepted before any wake,
  exactly like `/_bedrock/errors` (Origin check, retained access policy, cookies
  and auth stripped). Body `{ v: 1, samples: [{ m, l?, v, op }] }`, ≤16 KiB,
  ≤50 samples. Only declared `client` metrics; undeclared/invalid samples are
  dropped and counted, never 4xx-per-sample (one 400 for malformed bodies).
  Clamps: timing 0…600 s, counter add 1…100, gauge finite |v| ≤ 1e12.
  Rate: 600 browser samples per pebble per fixed minute, then 429 + Retry-After.
  Declarations come from the live child or `.bedrock-idle.json` in the retained
  release (the deploy writes `metrics` there), so idle pebbles are not woken.

## Storage

- Same `observability.sqlite`, same Worker, new record kind `custom`.
- Aggregated in the daemon before enqueueing (like RED) into UTC 1 m rows;
  rolled up to 1 h and 1 d. Retention 1 m/7 d, 1 h/90 d, 1 d/365 d.
- Series key: `(pebble, metric, version, labels)`. `version` is a short hash of
  `kind + unit + label schema + source`; changing any of those on deploy starts a new
  version and old versions stay readable until they expire. Label/description
  changes do not change the version (latest declaration wins for display).
- Declarations are stored in the telemetry DB per `(pebble, metric, version)`
  with first/last-seen times, so reads describe series even after a redeploy.
- Budget: a new logical category `custom` of **32 MiB**, carved from logs
  (logs 256 → 224 MiB), so the owner-approved 512 MiB total is unchanged.
  Per-pebble cap 8 MiB: over it, evict that pebble's oldest custom rows first;
  over the global cap, evict oldest globally. Count evictions. Physical pressure
  reclaims custom 1 m rows with raw resources/logs, and custom hour/day history
  before metric history.
- Excluded from backups like all telemetry. Deleting a pebble purges its custom
  series. Disposable and lossy under pressure: business-critical numbers belong
  in the pebble's own tables.

## Reading

- `GET /api/pebbles/:name/custom-metrics?since|from|to&step=1m|1h|1d&metric=&limit&cursor`
  → `{ ok, value: { definitions: [{ name, version, kind, unit, label, description,
  labels, source, first_seen, last_seen, current }], rows: [{ time, step, metric,
  version, labels, value }], cursor, range, coverage, drops, … } }`.
  Timing rows also include `p50`/`p95` as bucket ranges `{lower, upper, unit:"s", count}`.
  Scopes: `status` and `monitor` deploy actions; pebble globs apply.
- CLI: `bedrock metrics <pebble> --custom [metric]` (same `--since/--step/--json`).
- `bedrock status --json` per pebble: `custom_metrics: { count, last_seen }`.

## Monitor pebble

Generic rendering from the definitions, no per-metric code: counter → rate
bars; gauge → line with min/max band and last value; timing → p50/p95 band and a
histogram. Label values become series toggles. Client-sourced metrics are tagged
"browser-reported". The monitor dogfoods one client metric: `first_open`.
