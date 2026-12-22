# Jobs and sleep

Part of the [author guide](../AGENTS.md).

## Jobs

```ts
import { job, lt } from "bedrock";
// inside definePebble:
jobs: { prune: job("0 3 * * *", async ctx => {
  ctx.db.delete(notes).where(lt(notes.createdAt, Date.now() - 30 * 86400000)).run();
}) },
```

Cron has five fields: minute (0–59), hour (0–23), day (1–31), month (1–12), weekday
(0–7, 0/7 Sunday). Supports numbers, `*`, comma lists, inclusive ranges, `/steps`;
`5/20` means 5,25,45. Uses local server time. If both day and weekday are restricted,
either matching is sufficient (traditional cron). No named weekdays/months,
seconds field or catch-up. The daemon persists execution history and expected deadlines.
Production scheduling waits for release selection and exclusive startup. A job
claims its minute in SQLite before running so a restart cannot repeat it.
A crash after the claim can skip that run. Each process schedules
once per observed minute; skipped minutes are not replayed. DST follows the local
clock: missing local minutes are skipped and repeated local minutes can run twice.

By default a job executes inside a write transaction with `user: null`, logs failures with
its name, and automatically tracks Drizzle writes for sync after commit. No
`invalidate()` call is needed for these writes. Overlapping runs of the same job are
skipped (manual or scheduled); different jobs queue through the executor.

```sh
bedrock jobs ls notes --json
bedrock jobs run notes prune --json
bedrock jobs history notes --json
```

These use creator-authorized daemon APIs. The daemon sends `jobs.list` and
`jobs.run` (with `{ name }`) over child IPC, using `{ op, requestId, ...payload }`.
Replies are `{ op: "reply", requestId, value | error }`; stop is `{ op: "stop" }`
without a reply. Service-token operations use the same channel. Unknown
`/_bedrock/*` HTTP paths return the JSON 404; jobs have no HTTP control route.

## Idle lifecycle

Production pebbles without services may sleep after 15 quiet minutes.
`bedrock status`, the API and dashboard show `idle`, with no child process. The
next HTTP request, WebSocket upgrade or daemon operation needing the child waits
for a shared, health-checked start. Idle pebbles remain asleep across daemon
restarts. Explicitly stopped pebbles stay stopped until started. Deploy/rollback
and secrets changes with `--restart` still start a replacement normally. Backups
work without waking the pebble. `bedrock dev` never sleeps.

On Linux with delegated cgroup v2 memory support and enough free swap, a quiet
running pebble may instead be hibernated after 15 minutes: anonymous memory moves
to swap (compressed when the host provides compressed swap). The process, jobs,
services and timers keep running, and live state survives. The first request
after a long quiet period can take tens of milliseconds as pages fault back.
A pebble whose processes keep using CPU is not quiet, and one that needs its memory
straight back is left alone for longer.
There is nothing to configure. Development mode never hibernates.

**In-memory state and caches disappear on sleep.** Keep durable state in SQLite
or files. Any declared `service`, including an exclusive one, keeps the process
awake. Jobs do not: the daemon wakes a sleeping pebble about a minute before a
job is due, and does not let it sleep when one is due soon. Use a job for
scheduled work and a service for continuous background resources. Do not hide
background loops at module scope.

Open sync/application WebSockets, active HTTP uploads/response streams, queued
and detached work, IPC calls and unexpired resumable uploads prevent sleep.
Because Bun cannot reliably enumerate live timers/handles, the daemon also
conservatively scans server source and local imports. Timer/network/process or
dynamic APIs and unknown dependencies keep it running, including uses inside
handlers or comments; only `bedrock` and `node:path`/`path` external imports are
trusted. This heuristic favors leaving uncertain code awake. Do not rely on the
heuristic to declare background work: model it as a job or service.

When the scan is wrong about your pebble, say so:

```ts
definePebble({ name: "notes", sleep: true })
```

- `sleep: true` promises that nothing important runs outside requests and jobs,
  so timers, `fetch` and npm packages no longer keep the pebble awake. Timers
  stop and module-level state is lost whenever it sleeps. It cannot be combined
  with `services` (`INVALID_CONFIG`).
- `sleep: false` keeps the pebble awake, for example for a cache that is slow to rebuild.
- Leave it out to let Bedrock decide.
