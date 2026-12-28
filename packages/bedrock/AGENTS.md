# Building pebbles with Bedrock

Requires Bun ≥ 1.2, TypeScript and ESM. Use Bun ≥ 1.2.3 on development and daemon
hosts because earlier builds ignore the HTTP routes. The package ships TypeScript
source. Run everything with Bun. `pebble.ts` default-exports `definePebble(...)` and is the single
source of truth. The repository's `ARCHITECTURE.md` holds principles;
`docs/reference.md` holds implementation detail. This guide and its topic files in `guide/` ship in the package; `llms.txt` is a short index.

## Where to look

This page is enough for a small change. Read the topic file for the area you touch.

| Topic | Read it when you |
|---|---|
| [Functions](guide/functions.md) | write queries, mutations, idempotency keys or errors, or share modules between pebbles |
| [Database](guide/database.md) | change the schema, write migrations, do slow work around the database, or use raw SQL with live queries |
| [Auth](guide/auth.md) | choose `access`, open a public route, issue pebble tokens, or connect MCP clients with OAuth |
| [Storage](guide/storage.md) | store uploads or files |
| [Calling another pebble](guide/connections.md) | use data or features of another pebble |
| [Messages to people](guide/messages.md) | send email, Discord or phone notifications |
| [Previews](guide/previews.md) | try a change on a copy of live data |
| [Jobs and sleep](guide/jobs.md) | schedule work, or care when an idle pebble sleeps |
| [Sockets and services](guide/sockets-and-services.md) | run your own WebSocket protocol or a long-lived resource |
| [Browser client](guide/client.md) | build the UI: client, React hooks, `@bedrock/ui`, connection state, production assets |
| [AI agents](guide/ai-agents.md) | ask Codex, Claude or Antigravity for something |
| [Testing](guide/testing.md) | write unit or browser tests |
| [Operations](guide/operations.md) | install, deploy, back up, restore or repair a host; CLI rules and exit codes |
| [Credentials](guide/credentials.md) | set secrets, mint scoped tokens or create sign-in links |
| [Observability](guide/observability.md) | read errors, metrics, logs or alerts, or file and fix bug reports (`bedrock issues`) |

## A complete pebble

Install `bedrock` and `valibot` (or another Standard Schema validator); install
`drizzle-kit` as a dev dependency. Save the following as `pebble.ts`:

```ts
import {
  definePebble, query, mutation, bucket, job, BedrockError,
  sqliteTable, text, integer, eq, desc, lt,
} from "bedrock";
import * as v from "valibot";

export const notes = sqliteTable("notes", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  ownerId: text("owner_id").notNull(),
  body: text("body").notNull(),
  attachmentId: text("attachment_id"),
  createdAt: integer("created_at").notNull().$defaultFn(() => Date.now()),
});
export const attachments = bucket("attachments", {
  maxSize: "50mb", access: "owner", accept: ["image/*", "text/plain"],
});

export default definePebble({
  name: "notes", access: "users", sync: true,
  schema: { notes }, storage: [attachments],
  queries: {
    mine: query(({ db, user }) => db.select().from(notes)
      .where(eq(notes.ownerId, user!.id)).orderBy(desc(notes.createdAt))),
  },
  mutations: {
    add: mutation(v.object({ body: v.string(), attachmentId: v.optional(v.string()) }),
      async ({ db, user, storage }, { body, attachmentId }) => {
        if (attachmentId) await storage.get(attachments, attachmentId);
        return db.insert(notes).values({ ownerId: user!.id, body,
          attachmentId: attachmentId ?? null }).returning();
      }),
    remove: mutation(v.object({ id: v.string() }), ({ db, user }, { id }) => {
      const note = db.select().from(notes).where(eq(notes.id, id)).get();
      if (!note || note.ownerId !== user!.id)
        throw new BedrockError("FORBIDDEN", "You cannot remove this note.", "Choose one of your own notes.");
      return db.delete(notes).where(eq(notes.id, id)).returning();
    }),
  },
  jobs: {
    count: job("0 3 * * *", ({ db }) => { console.log(`Notes: ${db.select().from(notes).all().length}`); }),
  },
  routes: { "GET /api/health": () => new Response("ok") },
  // Add web: "./web/index.html" when you have a frontend.
});
```

Run `bedrock db generate`, commit `migrations/*.sql` (there is no `meta/`), then
`bedrock dev`. Data lives in `.bedrock/db.sqlite` and `.bedrock/files/`.
From a source install, `new`/`init` depend on `"bedrock": "link:bedrock"` (and
`"@bedrock/ui": "link:@bedrock/ui"`); the lockfile has no paths, so copies and
git worktrees just work. Never write `file:` paths; `bedrock doctor` in the
pebble flags them and prints the fix.
Dev uses a localhost daemon and a private child; the printed URL is
`http://notes.localhost:3000`. Protected pages use an email-picker login.
The default `bedrock new notes` React template includes a complete frontend, installs
dependencies, generates migrations and commits. `new --template minimal` is public
HTML; `init <name> [--template react]` scaffolds in the current empty directory.

## Common mistakes

- Importing `pebble.ts` as a runtime value in browser code bundles server code.
  Use `import type pebble` and type the client/hooks.
- Forgetting `schema` or `storage` registration. Register all tables through
  `schema` and exact bucket objects through `storage`.
- Treating sign-in as row authorization. Filter/check ownership in every handler;
  custom routes need these checks too.
- Assuming a job has a user. It runs with `null`; choose storage policies accordingly.
- Raw SQL writes without invalidation, or raw SQL query reads without tracking.
  Prefer Drizzle; pass table objects to invalidate, or SQL table names rather
  than schema export keys.
- Returning BigInt or executing transaction-control SQL in a handler/migration.
  Return JSON-compatible values and let Bedrock own transaction boundaries.
- Editing applied migrations, skipping migration generation or `bedrock db check`
  after merging branches, or putting runtime dependencies only in devDependencies. Commit new migrations and put
  production dependencies in dependencies.
- Hooks outside BedrockProvider, missing @bedrock/ui/styles.css, or assuming the
  shipped stylesheet generates arbitrary consumer Tailwind classes.
- A pebble `bunfig.toml` without `"bedrock/bundler"` in `[serve.static] plugins`.
  The page bundles two Reacts and renders blank (`reading 'useContext'` of null).
- Replaying an uncertain mutation or assuming jobs provide exactly-once delivery.
  Use idempotent application operations. Job overlap protection is process-local;
  a deploy handoff can briefly have two schedulers.
- Expecting rollback to undo schema/data or a backup to contain release code.
  Keep source/config backups too, inspect migrations, and test restores.
- Testing against ~/.bedrock or real Cloudflare/R2. Use temp directories and mocks.

Disk exhaustion: SQLite FULL and filesystem ENOSPC/EDQUOT surface as
`DISK_FULL` (HTTP 507), with the affected path and a free-space/quota hint.
Reads remain available; retry writes after freeing space, without restarting.
The mutation queue keeps SQLite's auto-rollback guard. Logs drop disk writes on
exhaustion, emit one stderr notice per outage and retry at most once a minute.
`bedrock doctor --json` reports available/total bytes for the daemon home and
configured data directory; it warns below 1 GiB or 5% available. Deploys check
available space before accepting the archive and before extracting it.
Backups check for twice the database + WAL size plus 64 MiB beside the database;
filesystem targets also reserve the object size plus 64 MiB before writing.
A disk-full backup is skipped independently and retried next cycle. Inspect
`backup-state.json` warnings, backup command results, doctor and daemon logs;
skipped snapshots never advance their success timestamps. Snapshot staging is
removed after failure/cancellation; the next snapshot also reclaims staging
owned by dead daemon PIDs before checking space.
