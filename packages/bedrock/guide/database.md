# Schema, migrations and live queries

Part of the [author guide](../AGENTS.md).

## Schema and migrations

The migration baseline is the `migrations/*.sql` files themselves; there is no
`meta/` folder (delete an old one, Bedrock ignores it). `bedrock db generate [name]`
replays every SQL file into a scratch database, diffs the result with the
pebble's registered schema (including imported tables not separately exported from
`pebble.ts`), and writes `migrations/<UTC YYYYMMDDHHMMSS>_<name>.sql`, or nothing when
the schema is unchanged. Timestamped names let two branches add migrations without
conflicts. Commit `migrations/*.sql` and run `bedrock db check` before you commit or
deploy: it fails when the files no longer replay (for example, two merged branches
added the same column; the error names the file) or when the schema changed
without a migration. `bedrock dev` warns about both at startup.

Generate refuses to drop columns unless you pass `--allow-data-loss`, refuses a new
NOT NULL column on an existing table without `.default(...)` (`$defaultFn` is not a
SQL default), and refuses a table that both loses and gains columns, because a rename looks like a drop plus an
add. For renames and backfills run `bedrock db new <name>` and write the SQL
(`ALTER TABLE notes RENAME COLUMN body TO text;`) by hand. Tables in the migrations
but not in `schema` (FTS, raw-SQL tables) are left alone; to drop a schema table,
remove it and write `DROP TABLE` with `db new`. Changes SQLite cannot `ALTER`
rebuild the table; a generated rebuild starts with `PRAGMA foreign_keys=OFF`, which
the runner honours outside the transaction, then checks foreign keys before commit.
Rebuilds drop the table's triggers, so recreate them in the same migration.

`bedrock db plan` previews pending SQL; `bedrock db migrate` applies it locally.
Dev/deploy apply migrations automatically. Never edit applied SQL: checksums are
recorded in `_bedrock_migrations`. Put each schema change in a new migration.
Bedrock atomically applies the pending batch. Keep all applied files and give
new files later names. Check merged migrations on populated data when warned about order. A batch that requests disabled foreign keys runs without
automatic cascades and checks references after every file. While an older
release is enabled, Bedrock rejects table and column removals. Keep other
changes compatible with both versions. Successful migrations persist if a later
startup step fails. Stop the pebble first for an incompatible maintenance change.

Deploy archives exclude `node_modules`, `.bedrock`, `.git`, `._*`, `.DS_Store`,
`.env` and `.env.*` at every depth, plus the archive itself. `.envoy/` and
`.environment` remain included. Git ignore rules are **not** applied: ignored
web/build output still ships. Use `bedrock deploy <clean-export-dir>` to ship less.
Scratch trees otherwise ship; compressed archives over 50 MB warn with the five
largest top-level directories and their uncompressed sizes (metadata only, no
symlink traversal). Dirty Git trees, including untracked files, also warn.
Human output prints warnings; JSON deploy output has `warnings: string[]` and
remains one value on stdout. Releases report `provenance: { commit, branch,
dirty }` in deploy/lifecycle/list/status responses, retained after daemon restarts
and rollback to describe the selected release. Missing Git, non-repositories and
older releases have null provenance fields; detached HEAD has a null branch.
Older clients/daemons continue deploying, but older daemons do not retain provenance.

Deploy keeps the last three code releases. `bedrock rollback notes` switches code,
not data; it refuses a target missing applied migrations. `--force` bypasses the
check when you have established compatibility. Restore a matching backup for
schema recovery; restarting the current code applies its pending migrations.

Custom HTTP routes may set `definePebble({ maxRequestBodySize: bytes })` (positive integer, default 90 MiB, maximum 1 TiB). The daemon ceiling is 1 TiB and forwards request bodies as streams; custom routes must stream them to bound memory. Storage bucket limits remain separate. Application sockets retain the original URL and headers before upgrade, including on Bun 1.2.

### Detached routes and jobs

Use `detached(handler)` for a route and `job(cron, handler, { transaction: false })`
for a job that awaits slow network I/O. Import both helpers from `bedrock`.
Existing handlers remain transactional by default.

```ts
routes: { "POST /api/refresh": detached(async (_request, _server, ctx) => {
  const rows = await fetch("https://example.com/items").then(r => r.json());
  await ctx.write(({ db }) => db.insert(items).values(rows).run());
  return Response.json(await ctx.read(({ db }) => db.select().from(items).all()));
}) },
jobs: { refresh: job("0 * * * *", async ctx => {
  const rows = await fetch("https://example.com/items").then(r => r.json());
  await ctx.write(({ db }) => db.insert(items).values(rows).run());
}, { transaction: false }) },
```

`DetachedContext` has `{ user, token, pebble, request, read, write, services }`. Direct `db`,
`storage`, and `invalidate` access throws `BedrockError` with a read/write hint.
`read(fn)` is a queued read-only transaction; `write(fn)` is a queued write
transaction with storage effects and sync notification after commit. Callbacks
receive `FunctionContext` and resolve their returned value. Await every slot and never retain its context or
perform slow network I/O inside it. A failed write rolls back only that slot;
earlier committed slots survive a later handler error. Route access gating and
identity stay the same; jobs retain `user: null`, scheduling, manual CLI runs,
and process-local overlap protection.

## Live queries and explicit invalidation

With `sync: true`, tracked Drizzle reads establish table read-sets. Committed writes
invalidate matching subscriptions; reruns use each subscriber's own user, debounce
for ~16 ms, and suppress identical results. Trigger/cascade effects are tracked
conservatively. Reads through `db.$client` bypass tracking; prefer Drizzle queries.
Writes through `ctx.db` in mutations, jobs, and routes are tracked automatically.
Explicit invalidation is only needed for raw SQL via `$client` or writes outside
bedrock; include affected tables for triggers/cascades. For external writes,
notify from a mutation, route, or job. Invalidation is emitted only on successful
commit.

```ts
routes: {
  "POST /api/prune": (_request, _server, ctx) => {
    ctx.db.delete(notes).where(lt(notes.createdAt, Date.now() - 30 * 86400000)).run();
    return Response.json({ ok: true });
  },
},
jobs: {
  prune: job("0 3 * * *", ctx => {
    ctx.db.delete(notes).where(lt(notes.createdAt, Date.now() - 30 * 86400000)).run();
  }),
},
```

The raw SQL escape hatch still needs explicit invalidation:

```ts
ctx.db.$client.exec("UPDATE notes SET body = trim(body)");
ctx.invalidate([notes]);
```

Custom routes keep `(request, server)` working and add context as the third
argument. They return Response/Promise<Response>. By default they run in a write transaction
(even GET); keep them short and use function APIs for normal app data.
