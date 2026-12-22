# Configuration, functions and composition

Part of the [author guide](../AGENTS.md).

## Configuration and functions

`definePebble` fields:

| Field | Meaning |
| --- | --- |
| `name` | 1–32 lowercase letters, digits, hyphens; start/end with a letter or digit; `auth`, `bedrock`, `www` reserved |
| `access` | `"public"` (default), `"users"`, `"creators"`, or `{ allow: ["a@x.com", "@company.com", "creators"] }` (`"creators"` admits the server's creators) |
| `schema` | Named Drizzle SQLite tables; `_bedrock_` SQL names reserved |
| `queries`, `mutations` | Maps of named `query(...)` / `mutation(...)` definitions |
| `storage` | Array of standalone registered bucket objects |
| `sync` | `true` enables reactive WebSocket subscriptions |
| `tokens` | `true` enables per-user pebble bearer tokens; disabled by default |
| `web` | Bun HTML entry path, or static directory, relative to pebble directory |
| `routes` | Bun handlers keyed by `"METHOD /path"`; `/_bedrock/` reserved |
| `sockets` | Application `socket({ open?, message, close?, drain? })` handlers by absolute path |
| `services` | Long-lived `service({ start, stop?, stopTimeout?, exclusive? })` definitions by unique name |
| `backup` | `{ directories: ["workspaces"], exclude?: ["**/node_modules/**"] }` |
| `jobs` | Map of `job(cron, handler)` definitions |
| `sleep` | `true` or `false` overrides whether a quiet pebble may [sleep](jobs.md#idle-lifecycle); omit to let Bedrock decide |

`query(fn)`, `query(standardSchema, fn)`, `mutation(fn)`,
`mutation(standardSchema, fn)`, and `mutation({ args, idempotencyKey?, run })` retain argument/result types. Standard Schema v1
validation may be async and transform input. Function names start with a letter,
then letters/digits/underscores; prototype names are rejected. Results must be
JSON-serializable. Dates cross the wire as strings and `undefined` becomes `null`.
Bedrock encodes a public result once before commit and reuses it for delivery and
idempotent replay. A serialization error rolls back the write.

Handlers receive `FunctionContext`:

```ts
{ db, user, token, tokens, pebble, storage, request, invalidate, services }
```

`db` is Drizzle over `bun:sqlite`; builders/operators are re-exported from
`bedrock`. `user` is `{ id, email?, name?, avatarUrl? } | null`. `pebble.name` is
read-only metadata. `request` is the incoming Request (jobs use a synthetic one).
`invalidate(tables: readonly (string | SQLiteTable)[]): void` adds registered
Drizzle table objects or SQL table names to post-commit sync notifications. Prefer
`ctx.invalidate([notes])` over `ctx.invalidate(["notes"])`; unknown names throw
`BedrockError("UNKNOWN_TABLE", message, hint)`.

Queries run inside read-only transactions. Mutations, and by default jobs and custom routes, run
inside write transactions, serialized within a process. Throwing rolls back SQL
and storage effects; errors become `BedrockError(code, message, hint)`. Middleware
executes inside the same transaction. Writes share one queue on the pebble's write
connection; queries, `ctx.read`, file reads and token checks share another on a
read-only connection. Each call is one slot, so slow work inside it delays
every other call in that queue. A write that waits never delays reads: until it commits, they see
the previous data. Do not rely on `TEMP` tables or connection `PRAGMA`s from a write in a query.
A slot longer than `BEDROCK_SLOW_SLOT_MS` (default 200 ms) logs one warning with
its kind, name and duration (plus `commit N ms` when the commit dominated);
repeats of the same name are summarized once a minute. In `bedrock dev`, in tests, and in production with
`BEDROCK_STRICT_SLOTS=1`, `fetch()` inside a slot throws `NETWORK_IN_SLOT` and
the slot rolls back. Move the fetch to a detached route, a detached job or a
service, then use `ctx.write` for the database part (see Detached routes and
jobs). Do not open nested transactions or schedule
detached writes after your handler returns. External network side effects cannot
be rolled back with SQLite.

Finalize raw `db.$client.prepare()` statements when finished. Bedrock closes
outstanding statements at shutdown, including on older Bun versions that leave
them open. If `DATABASE_CLOSE_FAILED` persists, check for cursors still held by
services and upgrade Bun.

Pebble commits normally leave WAL checkpointing to a short-lived Bun Worker at
about 1,000 pages. There is no checkpoint option. Readers and `VACUUM INTO`
backups can postpone progress: at 64 MiB of sampled WAL, the next write waits up
to 5 seconds for a checkpoint, then fails with `DATABASE_WAL_BUSY` if a held
reader still blocks it; finish held readers and retry. The limit allows one
polling interval and one transaction of overshoot. Raw `db.$client` SQL inside
queue slots shares this protection; standalone scripts must yield between short
batches and avoid held readers. Manual `PRAGMA wal_checkpoint(TRUNCATE)` still
works. A `DATABASE_CHECKPOINT_FAILED` warning means SQLite auto-checkpoint was
restored, so commits may pause again. Fix the reported cause; retries start after
30 seconds and double to a 10-minute cap without repeated failure warnings. A
successfully completed Worker restores background checkpointing and logs
`DATABASE_CHECKPOINT_RECOVERED` once. Close/shutdown cancels retries. On SQLite
3.7.0–3.51.2 (except patched 3.44.x ≥ 3.44.6 and 3.50.x ≥ 3.50.7),
`DATABASE_CHECKPOINT_UNSAFE_SQLITE` warns once per open: background Workers,
including the final shutdown Worker, are disabled to avoid SQLite’s WAL-reset
corruption bug. Upgrade Bun / use a build with newer SQLite (macOS may use
system SQLite). Auto-checkpoint remains enabled. The admission backstop still
applies in both fallback modes, using the writer for a non-waiting checkpoint
inside its queue slot. Read-only backup sources (`VACUUM INTO` writes a separate
file) remain supported. Overlapping release deploy/restart/rollback is refused on
vulnerable builds (`DATABASE_UNSAFE_SQLITE`); upgrade or stop the pebble first.
Local `db plan`/`db migrate` require a fixed build because a dev process may own
the same file. Avoid concurrent external SQL writers/checkpointers on old SQLite. For
commit-dominated slow slots, check SQLite locks, WAL reuse, storage contention and
these fallback warnings; a faster disk alone may not help. Shutdown attempts a
bounded final checkpoint; after a crash or cancelled checkpoint, keep the
`db.sqlite` and `db.sqlite-wal` files together for recovery. `bedrock dev` uses the
same checkpoint and shutdown behavior.

HTTP: `POST /_bedrock/q/<name>` or `POST /_bedrock/m/<name>`, with JSON arguments
(`null` without args), gives `{ ok: true, value }` or
`{ ok: false, error: { code, message, hint, data? } }` with the status from [Errors](#errors).

### Idempotency

A mutation sent with an idempotency key runs at most once per key for 24 h. The
retry gets the stored value back. The handler does not run again, nothing is
invalidated and no subscription re-runs.

- HTTP: header `Idempotency-Key: <key>`. WebSocket: field `idempotencyKey` on the
  `mut` message. Keys are 1–255 visible ASCII characters; otherwise
  `INVALID_IDEMPOTENCY_KEY` (400).
- Reusing a key with different args fails with `IDEMPOTENCY_KEY_REUSED` (409).
  Keys are scoped per mutation and per caller (pebble token, else user, else anonymous).
- A failed mutation stores nothing, so a retry runs it again.
- To dedupe calls the client cannot retry for you (a form resubmitted after a reload),
  derive the key from the args. A transport key wins over this one:

```ts
send: mutation({
  args: v.object({ requestId: v.string(), body: v.string() }),
  idempotencyKey: args => args.requestId, // null/undefined = no key
  run: ({ db }, { body }) => db.insert(messages).values({ body }).returning(),
}),
```

`client.mutate()` sends a fresh `crypto.randomUUID()` key with every call and
retries a lost result automatically (see [Browser client and React](client.md#browser-client-and-react)).

### Errors

Throw `new BedrockError(code, message, hint, detail?, { status?, data? })` for
expected failures. `data` is JSON context for the client (`error.data`);
unserializable data (cycles, BigInt) is dropped with a warning, never a 500.

The HTTP status (also `status` on WebSocket error frames) is, first match wins:
an explicit `status` from 400–599; Bedrock's own codes (`UNAUTHENTICATED` 401,
`FORBIDDEN` 403, `PEBBLE_STOPPED` 503, programming faults such as `READ_ONLY` 500, …);
`NOT_FOUND`/`*_NOT_FOUND` 404; `CONFLICT`/`*_CONFLICT` 409; `RATE_LIMITED` 429;
`INVALID_*` 400; any other `BedrockError` you throw 400. A plain `Error` or other
non-Bedrock throw becomes `FUNCTION_FAILED`/`INTERNAL_ERROR` with 500. Client and
React hook errors are `BedrockError`s carrying the same `data` and `status`.

```ts
// 01:30 happens twice when clocks go back; let the user pick a reading.
throw new BedrockError("TIME_CONFLICT", "This local time is ambiguous.",
  "Choose the earlier or later reading.", undefined,
  { data: { candidates: ["2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z"] } }); // 409

const { mutate, error } = useMutation("schedule");
error?.data; // { candidates: [...] }; error?.status === 409
```

## Composition

Composition uses ordinary TypeScript modules. Export maps from a module and spread
them into the pebble; the same pattern works for sockets and services:

```ts
import { definePebble } from "bedrock";
import * as audit from "./audit";

export default definePebble({
  name: "notes",
  schema: { ...audit.schema },
  routes: { ...audit.routes },
  jobs: { ...audit.jobs },
});
```

Choose distinct map keys: later object spreads overwrite earlier keys before
Bedrock sees them. Register each table once; duplicate SQL table names throw
`DUPLICATE_TABLE` with a repair hint.
