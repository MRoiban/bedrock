# Application sockets and services

Part of the [author guide](../AGENTS.md).

## Application sockets and long-lived services

Pebbles may declare application sockets independently of sync:

```ts
import { definePebble, socket, service } from "bedrock";
export default definePebble({
  name: "host", access: "users",
  services: { counter: service({
    stopTimeout: 5000,
    start(ctx) { ctx.log("Starting", ctx.dataDir); return { count: 0 }; },
    stop(value) { value.count = 0; },
  }) },
  sockets: { "/api/host": socket<number>({
    maxMessageSize: "16mb",
    // Optional: backpressureLimit: "32mb",
    open(ws, ctx) { ws.data.value = ctx.services.counter.count; },
    message(ws, data, ctx) { ws.send(data); },
    close(ws, code, reason, ctx) {},
    drain(ws, ctx) {},
  }) },
});
```

Socket paths are absolute and outside `/_bedrock`; service names must be
letter-led identifiers, excluding `constructor`, `prototype` and `__proto__`.
A socket cannot share a GET route. One Bun WebSocket handler dispatches sync and application connections by
socket data kind. Upgrades use the sync identity/access checks and require token
`socket:<registered path>` or `*`. Bearer validity is checked on messages and
read/write slots; daemon session sockets are revalidated every five minutes and
closed with 4001 on expiry/revocation (logout closes them immediately). The daemon
relays application text/binary frames and close codes, and Bun clients can send
Authorization headers. Browser clients use session cookies and ordinary
`new WebSocket(new URL("/api/host", origin.replace(/^http/, "ws")))`.

Callbacks receive detached contexts; no executor slot lasts for a connection.
Use `ctx.read`/`ctx.write` for short database work. Writes notify sync. These local callbacks can
return native values such as `bigint`. Public queries and mutations must still return JSON-compatible
values, encoded before commit and reused for delivery and idempotent replay. Native Bun
`send`, `getBufferedAmount`, and `drain` expose backpressure. `ws.data.value` is
application-owned per-connection state (type parameter of `socket<T>`).
`socket({ maxMessageSize?, backpressureLimit?, ...handlers })` accepts positive
integer bytes or size strings such as `"16mb"` (binary units). Incoming application
messages default to 1 MiB. Limits count UTF-8 bytes for text and bytes for binary,
not characters. The single Bun handler's ceilings accommodate the largest declared
socket; dispatch enforces each connection's own message limit with 1009
"Message too big". Bun rejects frames exceeding its overall ceiling before dispatch
(and may terminate them without a close frame). Sync retains its 64 KiB input
limit and existing slow-consumer closure behavior.

Application sockets do not close on backpressure by default. `send`, `sendText`
and `sendBinary` preserve Bun's return values: -1 means queued with backpressure,
0 means dropped, positive values mean sent bytes. Stop sending on -1, inspect
`getBufferedAmount()`, and continue from `drain`; applications own this throttling.
An optional per-socket `backpressureLimit` closes with 1013 "Slow consumer" when
buffered output exceeds it. Native topic publish/fanout is outside this per-send
check; use per-connection sends for bounded application protocols. Without a
configured limit, Bun's output ceiling is 2 GiB minus one; it is not a safe queue
size to target. Callback failures log and close with 1011. Applications own their
protocol, row authorization and reconnect policy.

The daemon accepts frames up to 64 MiB and bounds each relay direction's send
queue to 64 MiB (checked before enqueueing); the pre-upgrade queue is bounded to
64 MiB and 100 messages. For upstream-to-downstream backpressure it pauses Bun
client reads and resumes them on downstream drain. Already decoded frames can
still arrive: exceeding the byte budget closes both sides with 1013 "Slow
consumer". On older Bun versions without pause/resume, the same close bound
applies. Downstream-to-upstream sends check `bufferedAmount` and close both sides
before exceeding the bound. Whole 10 MiB text and binary messages are supported;
frame larger transfers or use HTTP. The bound covers queued payload bytes, not
WebSocket framing overhead or the currently decoded input frame.

`service({ start(ctx), stop?(value), stopTimeout?: milliseconds, exclusive?: boolean })`
returns the awaited start value through `ctx.services` in function, route,
socket and job contexts. ServiceContext is `{ pebble, dataDir, read, write, log,
signal }`, with no lifetime transaction. Use `write` for raw SQL invalidation.

Use `exclusive: true` for a service that owns a port, browser profile, lock or
upstream sync:

```ts
services: {
  browser: service({
    exclusive: true,
    start(ctx) { return openBrowserProfile(ctx.dataDir); },
    stop(browser) { return browser.close(); },
  }),
}
```

Non-exclusive services start first, in map declaration order, before HTTP and
health readiness. Exclusive services then start in their declaration order,
after the previous child exits. Non-exclusive services must not depend on
exclusive values; exclusive services can use earlier values through
`ctx.read`/`ctx.write` contexts. Standalone `startPebble` (including test suites)
starts both groups immediately before returning.

Within one daemon, exclusive services never run in two releases of one pebble
at once, across deploy, rollback, restart, crash restart and daemon stop/start.
There is a gap from old stop through new startup; HTTP, sockets and ordinary
services retain the zero-downtime swap. Handlers touching an exclusive service
during the gap get `SERVICE_NOT_STARTED` with a retry/logs hint. See the
[reference measurement](../../../docs/reference.md#11-application-sockets-and-long-lived-services)
for the trivial handoff cost; your service startup adds to that gap.

Deploy, rollback and restart results report
`exclusive_services: "none" | "running" | "failed"`. A thrown start reports
`SERVICE_START_FAILED`. Failed exclusive startup
unwinds the exclusive services already started, then the child gracefully stops
and exits non-zero; normal crash backoff retries it, marking it `crashed` after
five failures, then retrying indefinitely every 4.5–5 minutes. The replacement
is already selected. CLI warnings point
to `bedrock logs <name>` (stderr, including with `--json`). Failed startup before
activation still leaves the previous release serving. Secrets `--restart`
also returns the exclusive-service result.

Stopping closes the listener, sends 1012 "Service restart" to sockets, aborts
the service signal, and stops services in reverse actual-start order, across
both groups. An in-progress exclusive start is awaited for cleanup; the
supervisor can still force-kill it. The shared deadline is the maximum declared
`stopTimeout`, at least 2000 ms and capped at 30000 ms (positive integer
milliseconds), followed by 1000 ms before SIGKILL. Retired releases first get
up to three seconds to drain HTTP. Startup failures before readiness unwind
started services too. SIGTERM and IPC stop run cleanup; crashes/forced kills
cannot guarantee it. In-memory state does not survive deploys/restarts.

Two daemons sharing `BEDROCK_HOME` (unsupported) and a separate `bedrock dev`
with its own data directory are not covered. Subprocesses and remote work that
outlive the child need an application lease for stronger shared-resource
guarantees.

`ServicesOf<typeof pebble>` derives service values; annotate
`FunctionContext<ServicesOf<typeof pebble>>` or `DetachedContext<...>` (using a
separate services definition to avoid circular inference) for checked handler
service names/results. Helper callbacks otherwise retain the open service map.
