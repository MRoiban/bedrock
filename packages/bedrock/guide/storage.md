# File storage

Part of the [author guide](../AGENTS.md).

## Storage

```ts
const attachments = bucket("attachments", {
  maxSize: "50mb", access: "owner", accept: ["image/*"],
});
// definePebble({ storage: [attachments], ... })
```

Names use `[a-z0-9_-]{1,32}` and must be unique. `maxSize` accepts bytes or a size
string. Access: `"public"`, `"users"`, `"owner"`, or async
`(ctx, fileMetadata) => boolean`. Anonymous jobs need a policy that permits their
operation; an owner bucket requires a user. Owners may delete their own files;
other deletion requires a custom policy. Register the exact bucket object.

```ts
const file = await ctx.storage.put(attachments, new Blob(["hello"]), { name: "hello.txt", mime: "text/plain" });
const blob = await ctx.storage.get(attachments, file.id);
const files = await ctx.storage.list(attachments, { limit: 100 });
await ctx.storage.delete(attachments, file.id);
```

Omit optional properties rather than setting them to `undefined` under strict
optional-property types. `put` accepts Blob/ReadableStream and returns FileMetadata;
`get` returns Blob; `list` returns metadata with optional `ownerId`, `limit` (1–1000),
`cursor`. Metadata: `id, bucket, ownerId, name, mime, size, sha256, createdAt`.
Writes require a mutation, route, or job and roll back with the SQL transaction.
Verify an owner-bucket attachment with `get` before linking its id to a row.

HTTP: POST `/_bedrock/files/<bucket>`; GET/HEAD/DELETE
`/_bedrock/files/<bucket>/<id>`. Downloads enforce access, support Range and safe
content headers. The SDK chunks uploads above 90 MiB transparently. Metadata is
in `_bedrock_files`; local files are `data/files/<bucket>/<id>`. Synced storage
list queries rerun after committed upload/delete operations.

Bucket hooks receive `FunctionContext`. `admit(ctx, candidate)` runs before bytes
are accepted, with `{ bucket, name, mime, size, ownerId, meta }`; `size` is the
declared size or `null`. It runs again with the final size inside the commit write
transaction, before inserting `_bedrock_files`. **The commit-time check is
authoritative and serialized in the single-writer queue**, so a `SUM(size)` query
can enforce quotas without races. Keep hooks short; never perform network I/O in
an executor slot. `onStored(ctx, file, meta)` runs immediately after the file
metadata insert in that same transaction. Throwing rolls back app rows, metadata,
and the new blob. `BedrockError` is exported from `bedrock`; its code, message,
and hint pass through to clients.

Tokens and upload hooks compose: a ShareX-style upload route can use a pebble
token granting `files:assets:upload`, while `admit` and `onStored` record
`ctx.token.id` with the uploaded file. Staged uploads retain the same user and
token across authorization and commit slots; every slot checks permissions.
Chunk status (`GET .../uploads/<uid>`) and cancellation (`DELETE .../uploads/<uid>`) require upload permission too, rather than file delete permission.
Token clients omit cookies on fetch and XHR; browser session uploads retain them.

For example, with an app-defined `used(db, ownerId)` performing `SUM(size)`,
`QUOTA`, and a registered `assetRows` table:

```ts
import { bucket, BedrockError } from "bedrock";
export const assets = bucket("assets", {
  maxSize: "2gb", access: "owner",
  admit: ({ db, user }, file) => {
    if (file.size !== null && used(db, user!.id) + file.size > QUOTA)
      throw new BedrockError("QUOTA_EXCEEDED", "Your safe is full.", "Delete files or ask for more space.");
  },
  onStored: ({ db }, file, meta) => {
    db.insert(assetRows).values({ fileId: file.id, ownerId: file.ownerId, size: file.size }).run();
  },
});
```

Upload `meta` is untrusted JSON: apps must validate it in `admit`/`onStored`
before using it. It is passed to hooks and persisted in chunk manifests, never
stored in `_bedrock_files`. Single uploads send percent-encoded JSON in
`x-bedrock-file-meta`; chunk start sends a `meta` JSON field. Both are limited to
4 KiB after percent encoding. Server puts accept `{ name, mime?, meta? }` and run
both hooks too. Their Blob/stream work stays inside the caller's transaction;
server code is trusted to avoid slow network streams there.

HTTP upload bodies stream into `data/uploads/staging/<uuid>` outside executor
slots. Single uploads use a short read slot for authorization/admission, stream
with a cap of min(bucket maxSize, 90 MiB), then use a short write slot to re-check
access/admission, rename the staged file into place, insert metadata, and run
`onStored`. Chunk assembly and hashing also happen outside slots. Each upload id
has its own serialization lock; different uploads can stream concurrently.
Staging is deleted on controlled failures/disconnects and stale staging (>24 h)
is cleaned at startup and hourly. Sync invalidation fires only after commit.

Chunk protocol: `POST .../uploads` with `{ name, mime?, size, sha256?, meta? }`
returns `{ uploadId, chunkSize }`. `PUT .../uploads/<uid>/<n>` sends sequential
32 MiB chunks (last may be shorter); replacement is atomic. `GET .../uploads/<uid>`
returns `{ uploadId, size, chunkSize, received: number[] }`, listing only complete
chunks, with the same user/bucket authorization. `DELETE .../uploads/<uid>`
uses that same authorization, waits for active chunk writes through the per-upload
serialization lock, and removes the manifest and all chunk files. Success is 204;
a repeat, expired handle, or already-completed upload returns 404
`UPLOAD_NOT_FOUND`. Completion and cancellation share the lock: if completion wins,
the committed file remains; if cancellation wins, completion returns 404 and no
file is created. Cancellation never removes completed files or another user's
upload. `POST .../uploads/<uid>/complete`
accepts no body or `{ sha256 }`. Digests are lowercase hex SHA-256; if declared at
start or completion, each must match the assembled bytes or completion throws
`UPLOAD_CHECKSUM_MISMATCH`. Size is always verified. Upload state expires after
24 hours and survives restarts. A failed commit keeps completed chunks available
for retry. Successful completion stores a receipt in the same transaction. Retrying
completion with the same upload ID returns the same file while it exists. An
explicit cancel still removes an unfinished upload. Startup isolates malformed
manifests. Cleanup runs hourly and at upload creation. Token-backed uploads keep
their original hook identity and recheck the grant at commit.
A failed server-side `storage.put` aborts the transaction even if its caller
catches the error. A service called inside a slot must use the current context.
Awaiting another read or write on the same queue raises `NESTED_SLOT`.
