import { and, eq } from 'drizzle-orm';
import type { PebbleConfig, FunctionContext, FileMetadata } from '../config/types';
import type { createExecutor } from '../runtime/functions';
import { errorResponse } from '../runtime/http';
import { storageError, fileInfo, sizeBytes, headerMeta } from './config';
import { files } from './schema';
import { createUploads, CHUNK_SIZE, SINGLE_LIMIT } from './uploads';
import { rm } from 'node:fs/promises';
import { stage, withUploadBody } from './staging';
import { authorizeUpload, adoptStored } from './index';
const inlineSafe = (mime: string) => /^(image\/(png|jpeg|gif|webp|avif|bmp)|video\/(mp4|webm|ogg)|audio\/(mpeg|mp4|ogg|wav|webm)|application\/pdf|text\/plain)$/.test(mime);
export function downloadHeaders(file: FileMetadata, isPublic: boolean) {
  return new Headers({
    'Content-Type': file.mime, 'Content-Length': String(file.size), ETag: `"${file.sha256}"`,
    'Cache-Control': isPublic ? 'public, max-age=3600' : 'private, no-store',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox', 'Accept-Ranges': 'bytes',
    'Content-Disposition': `${inlineSafe(file.mime) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name).replaceAll("'", '%27')}`,
  });
}

export function fileResponse(request: Request, file: FileMetadata, blob: Blob, options: { cache?: string; disposition?: 'inline' | 'attachment' } = {}): Response {
  const headers = downloadHeaders(file, false);
  headers.set('Cache-Control', options.cache ?? 'private, no-store');
  if (options.disposition === 'attachment') headers.set('Content-Disposition', headers.get('Content-Disposition')!.replace(/^inline/, 'attachment'));
  if (request.headers.get('if-none-match') === headers.get('etag')) return new Response(null, { status: 304, headers });
  const range = request.headers.get('range');
  if (range && (!request.headers.has('if-range') || request.headers.get('if-range') === headers.get('etag'))) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    let start = 0, end = file.size - 1;
    if (match) { if (match[1]) { start = Number(match[1]); if (match[2]) end = Math.min(end, Number(match[2])); } else if (match[2]) start = Math.max(0, file.size - Number(match[2])); }
    if (!match || !match[1] && !match[2] || start > end || start >= file.size || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      headers.set('Content-Range', `bytes */${file.size}`); headers.delete('Content-Length'); return new Response(null, { status: 416, headers });
    }
    headers.set('Content-Range', `bytes ${start}-${end}/${file.size}`); headers.set('Content-Length', String(end - start + 1));
    return new Response(request.method === 'HEAD' ? null : blob.slice(start, end + 1), { status: 206, headers });
  }
  return new Response(request.method === 'HEAD' ? null : blob, { headers });
}
export function createFileHandler(pebble: PebbleConfig, execute: ReturnType<typeof createExecutor>, root: string) {
  const uploads = createUploads(root);
  async function handle(request: Request) {
    try {
      const parts = new URL(request.url).pathname.slice('/_bedrock/files/'.length).split('/');
      const [bucket = '', id, uploadId, action] = parts;
      const config = pebble.storage?.find(value => value.name === bucket);
      if (!config) throw storageError('BUCKET_NOT_FOUND', 'Unknown storage bucket.');
      const method = request.method;
      // Streaming can outlive a token. Resolve it again inside each slot.
      const identity = await execute.identify(request);
      const slot = (kind: 'query' | 'mutation', handler: Parameters<typeof execute.storage>[2]) =>
        execute.storage(kind, request, handler, identity);
      if (!id && method === 'POST') {
        if (!request.body) throw storageError('INVALID_FILE', 'Upload body is required.');
        const info = { ...fileInfo(request.headers.get('x-bedrock-file-name') ? decodeURIComponent(request.headers.get('x-bedrock-file-name')!) : 'file', request.headers.get('content-type') ?? undefined), meta: headerMeta(request.headers.get('x-bedrock-file-meta')) };
        const declared = request.headers.has('content-length') ? Number(request.headers.get('content-length')) : null;
        if (declared !== null && (!Number.isSafeInteger(declared) || declared < 0 || declared > SINGLE_LIMIT)) throw storageError('FILE_TOO_LARGE', 'Invalid single upload size.');
        await slot('query', ctx => authorizeUpload(config, ctx, { ...info, bucket, size: declared, ownerId: ctx.user?.id ?? null }));
        const staged = await stage(root, request.body, Math.min(SINGLE_LIMIT, sizeBytes(config.maxSize)), request.signal);
        try {
          const result = await slot('mutation', ctx => { request.signal.throwIfAborted(); return adoptStored(ctx.storage, config, staged, info); });
          return Response.json(result.value, { status: 201 });
        } finally { await rm(staged.path, { force: true }); }
      }
      if (id === 'uploads') {
        if (!uploadId && method === 'POST') {
          await uploads.cleanup();
          const input = await request.json();
          const result = await slot('query', ctx => uploads.start(bucket, config, ctx, input));
          return Response.json(result.value, { status: 201 });
        }
        if (uploadId) return await uploads.serial(uploadId, async () => {
          const completing = action === "complete" && method === "POST" && parts.length === 4;
          const input = completing && request.body ? await request.json() : {};
          const receipt = (ctx: FunctionContext) => {
            const row = ctx.db.$client.query("SELECT file_id FROM _bedrock_upload_receipts WHERE upload_id=?").get(uploadId) as { file_id: string } | null;
            if (!row) return;
            const file = ctx.db.select().from(files).where(eq(files.id, row.file_id)).get();
            if (!file || file.bucket !== bucket || file.ownerId !== (ctx.user?.id ?? null)) throw storageError("UPLOAD_NOT_FOUND", "Upload does not exist.");
            if (input?.sha256 !== undefined && input.sha256 !== file.sha256) throw storageError("UPLOAD_CHECKSUM_MISMATCH", "Completion digest differs from the stored file.");
            return file;
          };
          const result = await slot('query', async ctx => {
            const done = (completing || method === "GET" && parts.length === 3) && receipt(ctx);
            if (done) return { done };
            const upload = await uploads.load(uploadId, bucket, ctx);
            const { admit: _admit, ...policy } = config;
            await authorizeUpload(policy, ctx, { ...upload, meta: upload.meta });
            return { upload };
          });
          const value = result.value as { done: FileMetadata } | { upload: Awaited<ReturnType<typeof uploads.load>> };
          if ("done" in value) {
            if (completing) return Response.json(value.done, { status: 201 });
            return Response.json({ uploadId, completed: true, size: value.done.size, chunkSize: CHUNK_SIZE,
              received: Array.from({ length: Math.ceil(value.done.size / CHUNK_SIZE) }, (_, n) => n) });
          }
          const upload = value.upload;
          if (method === 'DELETE' && parts.length === 3) {
            await uploads.remove(uploadId);
            return new Response(null, { status: 204 });
          }
          if (method === 'GET' && parts.length === 3) return Response.json(await uploads.status(uploadId, upload));
          if (completing) {
            const staged = await uploads.complete(uploadId, upload, input?.sha256, request.signal);
            try {
              const committed = await slot('mutation', async ctx => {
                request.signal.throwIfAborted();
                const done = receipt(ctx);
                if (done) return done;
                const file = await adoptStored(ctx.storage, config, staged, upload);
                ctx.db.$client.query("INSERT INTO _bedrock_upload_receipts VALUES (?, ?)").run(uploadId, file.id);
                return file;
              });
              await uploads.remove(uploadId).catch(error => console.error("Upload cleanup failed", error));
              return Response.json(committed.value, { status: 201 });
            } finally { await rm(staged.path, { force: true }).catch(error => console.error("Staging cleanup failed", error)); }
          }
          if (action !== undefined && method === 'PUT' && parts.length === 4 && request.body) {
            await withUploadBody(request.body, request.signal, stream => uploads.chunk(uploadId, upload, action, stream));
            return new Response(null, { status: 204 });
          }
          throw storageError('UPLOAD_NOT_FOUND', 'Unknown chunk upload endpoint.');
        });
        throw storageError('UPLOAD_NOT_FOUND', 'Unknown chunk upload endpoint.');
      }
      if (id && parts.length === 2 && method === 'DELETE') {
        await slot('mutation', ctx => ctx.storage.delete(config, id));
        return new Response(null, { status: 204 });
      }
      if (id && parts.length === 2 && (method === 'GET' || method === 'HEAD')) {
        const result = await slot('query', async ctx => {
          const blob = await ctx.storage.get(config, id);
          const file = ctx.db.select().from(files).where(and(eq(files.id, id), eq(files.bucket, bucket))).get()!;
          return { blob, file };
        });
        const { blob, file } = result.value as { blob: Blob; file: FileMetadata };
        return fileResponse(request, file, blob, { cache: config.access === 'public' ? 'public, max-age=3600' : 'private, no-store' });
      }
      throw storageError('FILE_NOT_FOUND', 'Unknown file endpoint.');
    } catch (error) { return errorResponse(error); }
  }
  return { handle, active: () => uploads.active(), cleanup: () => uploads.cleanup() };
}
