# Bedrock resource measurements

Local comparison against `45209f2` on Linux x86-64, Bun 1.4.3 and SQLite 3.53.4.
All runs used disposable homes, synthetic pebbles and loopback HTTP. They did
not use production data or logins. These results describe the workloads below.
Application code, disk latency, concurrency and available memory all matter.

## Runtime compatibility

The normal verification version is Bun 1.4.3. Focused database, telemetry,
alert, identity and React tests also ran on 1.2.0, 1.2.3, 1.2.22 and 1.4.5.
Deployment and creator access passed on 1.2.3, 1.2.22, 1.4.3 and 1.4.5.
The [HTTP router arrived in 1.2.3](https://bun.com/blog/bun-v1.2.3).
A minimal HTTP check reproduced the 404 fallback on 1.2.0 and 1.2.2. Both
now report the required version when attempting a deployment.

Older Bun builds can leave prepared statements alive at strict close. A
one-time in-memory check selects a compatibility path only on those builds.
It adds tracking overhead for uncached prepares. For example, a 100,000-prepare
stress run on Bun 1.2.22 took about 263 ms with tracking and 203–244 ms without
it. This overhead does not apply on the benchmark runtime. Use the tested
1.4.3 build for the closest comparison.

## Repeating the measurements

Run the following commands in a source checkout with dependencies installed.
Use the same Bun and temporary filesystem for both versions. For the older
revision, copy only `footprint-bench.ts` and `probe-benchmark.ts` from this
revision into its `packages/bedrock/test/` directory.

```sh
bun packages/bedrock/test/footprint-bench.ts
bun packages/bedrock/test/probe-benchmark.ts
bun packages/bedrock/test/telemetry-retention.ts low
bun packages/bedrock/test/telemetry-retention.ts high
```

The footprint benchmark prints JSON per workload. The Linux probe starts 24
children, counts readiness probes and measures their combined proportional set
size (PSS), which divides shared pages among the processes mapping them. The
retention scripts advance the sample clock. An eight-day replay takes minutes.

## CPU, writes and memory

Medians from five paired footprint runs in alternating order on tmpfs. The CPU
column includes all threads in the benchmark process. The writer opens, writes
and closes SQLite, including the final checkpoint. Write volume is Linux
[`/proc/self/io` `wchar`](https://man7.org/linux/man-pages/man5/proc_pid_io.5.html),
including WAL, database and temporary-file writes. These are bytes submitted to
the kernel. Physical device writes depend on the filesystem and storage hardware.

| Workload | Previous CPU | Revised CPU | Previous writes | Revised writes |
| --- | ---: | ---: | ---: | ---: |
| 200,000 request observations | 295 ms | 101 ms | | |
| Seven minutes at 1 pebble | 628 ms | 183 ms | 36.7 MB | 17.5 MB |
| Seven minutes at 6 pebbles | 949 ms | 300 ms | 70.0 MB | 33.2 MB |
| Seven minutes at 24 pebbles | 2,275 ms | 625 ms | 202.0 MB | 95.3 MB |
| 50 cleanup passes over 50,000 recent job records | 1,450 ms | 2.3 ms | | |
| 100,000 pipe lines under the existing rate limits | 184 ms | 43 ms | | |
| 20 status reads across 6 pebbles | 2,187 ms | 347 ms | | |

Each simulated second adds one request per pebble, including latency buckets
and an in-flight gauge. All three writer cases retained 310 rows per pebble
and dropped zero inputs. The alert case had no expired rows. The pipe test
isolates decoding, redaction and rate checks with storage disabled. It checks
that every line was either accepted or counted as rate-limited. The status test
uses 1,080 samples per stopped pebble, spread across four traffic classes.
It checks all 270 completions per class on every response. Median elapsed time
for those 20 calls fell from 1,870 ms to 317 ms.

Three paired readiness runs measured **380.1 MiB to 364.0 MiB** combined child
PSS after warm-up. Three further pairs after the compatibility fixes measured
390.9 MiB to 371.2 MiB. PSS varies with other processes sharing the same
libraries. The children were small pebbles without jobs, services, OAuth or a
web bundle. Larger pebbles still pay for the features they use. The measurements
used the existing process settings, per-pebble limits and hibernation rules.

## Retention and recovery

Both eight-day replays used 24 pebbles. The low case sent one request per
minute, logs every ten minutes and cgroup samples from 20 pebbles. The high
case used 60 requests per minute, a log per minute and samples from all 24.
It replayed the final five minutes at one-second resolution. Both versions
had identical per-tier row counts, time bounds, byte accounting and evictions.
All integrity checks passed.

| Replay | Previous elapsed | Revised elapsed | New inputs dropped | Existing rows evicted under physical pressure |
| --- | ---: | ---: | ---: | ---: |
| Low | 184 s | 77 s | 0 | 0 |
| High | 280 s | 108 s | 0 | 234,752 |

The high case retained 300 one-second rows per pebble. Its oldest raw logs and
events still expired early under the existing physical cap. The lower write
volume comes from combining changes in a transaction and checkpointing less
often. A live WAL may therefore be larger at any one instant. The [telemetry
contract](reference.md#daemon-telemetry) explains the 2 MiB checkpoint trigger
and the 512 MiB physical budget.

Regression tests reopen an uncheckpointed database and WAL without a shared
memory file, block a checkpoint with an external reader, abort a batch while
writing drop counters, and reopen an alert store without room for new indexes.
These exercise SQLite recovery and admission behavior. They do not simulate
a physical power failure.

## Fifteen minutes with live traffic

Two isolated daemons ran side by side on the host filesystem with six synthetic
pebbles each. Each pebble had a WebSocket subscription, a GET and a query every
second, an insert every five seconds followed by an idempotent retry, and an
event stream response every seven seconds. The driver read status every ten
seconds and sampled memory once per minute.

Both versions completed 13,728 application requests and 90 status calls, delivered
1,086 subscription results including the six initial values, and committed
exactly 180 rows per pebble. There were no mismatches or reported telemetry drops.

| Measurement | Previous | Revised |
| --- | ---: | ---: |
| Daemon CPU time including Workers | 51.3 s | 21.6 s |
| Combined child CPU time | 23.4 s | 23.5 s |
| Bytes submitted by the daemon | 329 MB | 176 MB |
| Median PSS of daemon and six children | 175.3 MiB | 168.3 MiB |
| Query and mutation p50 | 1.75 ms | 1.79 ms |
| Query and mutation p99 | 8.08 ms | 6.78 ms |
| Status p50 | 3,107 ms | 140 ms |

This was one comparison on a busy shared disk. The test suite also ran during
part of it. Absolute latencies varied with contention. Median application
latency and child CPU were close, with small increases in this sample. The
largest gains were in the daemon, especially status reads with active sockets.
The driver checked a subscription after giving an outstanding update up to two
seconds to arrive. An earlier fixed-tick check could run immediately after a
write when a long status call put the driver behind schedule.

### Storage check with the final code

A separate run repeated the workload for 420 rounds on a block-backed filesystem
with the test suite stopped. The original daemon reported `TELEMETRY_UNAVAILABLE`
and the driver stopped its run at the round 290 status check. The revised daemon
finished all 420 rounds with 6,408 application requests, 42 successful status
checks, all 510 subscription results and no reported drops.

Only the first 240 rounds had complete measurements for both versions. Those
rounds included 3,660 requests and 24 status checks per version. Linux
[`write_bytes`](https://man7.org/linux/man-pages/man5/proc_pid_io.5.html)
accounted for 55.8 MB and 35.9 MB respectively, with zero cancelled bytes
in either interval. That is a 36% reduction for the same work. The original
took 276 seconds and the revision took 240. Query and mutation p50 rose from
2.83 to 3.19 ms in that interval, while p99 was 9.77 and 9.68 ms. These
measurements support a reduction in daemon work. They do not establish an
improvement in every request's latency.

## Local HTTP and CLI checks

A loopback driver ran six pebbles behind the daemon. Each HTTP route was warmed
with 2,000 requests, then measured for 8,000 requests at concurrency 16. The
simple GET returned `ok`. The POST query ran `SELECT 42`. Five paired runs gave
the following medians.

| Request | Previous requests/s | Revised requests/s | Previous p99 | Revised p99 |
| --- | ---: | ---: | ---: | ---: |
| GET route | 9,368 | 9,954 | 3.89 ms | 3.77 ms |
| POST query | 8,883 | 9,275 | 3.15 ms | 2.94 ms |

The CLI comparison used 12 alternating fresh processes after one warm-up per
command, with stdout redirected. Median `--help` wall time went from 65 ms
to 23 ms and peak RSS from 46.4 MiB to 30.0 MiB. Shell completion
(`__complete de`) went from 61 ms to 16 ms. A separate test runs help,
version and completion with dependency auto-install disabled.

The React shell test bundles the Notes example with its real stylesheet and
stubbed identity. It checks one account request for a simultaneous menu and gate
mount, keyboard focus, light and dark themes, and alignment at widths from
320 to 1,440 CSS pixels. Application styles can change the content width and
spacing, or a pebble can use its own layout.
