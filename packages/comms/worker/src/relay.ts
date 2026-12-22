import { buildMime, RelayError, validateMail } from "./mime";

export interface RelayEnv { COMMS_RELAY_TOKEN?: string; EMAIL: SendEmail }
type MakeMessage = (from: string, to: string, raw: string) => EmailMessage;
// JSON escaping can expand text beyond the raw MIME limit; bound the stream too.
export const MAX_REQUEST_BYTES = 7 * 1024 * 1024;
const encoder = new TextEncoder();

/** Hash to equal-length arrays, then use the runtime's constant-time comparison. */
async function authorized(header: string | null, token: string | undefined) {
  const [given, expected] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(header ?? "")),
    crypto.subtle.digest("SHA-256", encoder.encode(`Bearer ${token ?? ""}`)),
  ]);
  const equal = crypto.subtle.timingSafeEqual(given, expected);
  return equal && !!token;
}

async function readJson(request: Request) {
  const tooLarge = () => new RelayError("MESSAGE_TOO_LARGE", "The relay request exceeds 7 MiB.", 413);
  if (Number(request.headers.get("content-length")) > MAX_REQUEST_BYTES) throw tooLarge();
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REQUEST_BYTES) { await reader.cancel(); throw tooLarge(); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)); }
  catch { throw new RelayError("INVALID_JSON", "Send a UTF-8 JSON object.", 400); }
}

const BINDING_ERRORS: Record<string, [number, string]> = {
  E_SENDER_NOT_VERIFIED: [403, "The sender is not verified for Email Routing."],
  E_SENDER_DOMAIN_NOT_AVAILABLE: [403, "The sender domain is unavailable for Email Routing."],
  E_RECIPIENT_NOT_ALLOWED: [403, "The recipient is not a verified Email Routing destination address."],
  E_RATE_LIMIT_EXCEEDED: [429, "Email Routing's sending rate limit was reached."],
  E_DAILY_LIMIT_EXCEEDED: [429, "Email Routing's daily sending limit was reached."],
  E_TOO_MANY_ATTACHMENTS: [400, "Email Routing allows at most 32 attachments."],
};

/** Only recognized codes cross the boundary: provider errors may contain private data. */
export function bindingError(error: unknown) {
  const value = error as { code?: unknown; message?: unknown } | null;
  const code = [value?.code, value?.message, typeof error === "string" ? error : undefined]
    .filter((value): value is string => typeof value === "string")
    .flatMap(value => value.match(/\bE_[A-Z_]+\b/g) ?? []).find(code => Object.hasOwn(BINDING_ERRORS, code));
  if (!code) return new RelayError("SEND_FAILED", "Email Routing could not send the email; try again later.", 502);
  const [status, message] = BINDING_ERRORS[code]!;
  return new RelayError(code, message, status);
}

/** Unknown routes, methods and credentials have the same empty response. */
export async function relayFetch(request: Request, env: RelayEnv, makeMessage: MakeMessage) {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/send" ||
      !await authorized(request.headers.get("authorization"), env.COMMS_RELAY_TOKEN)) return new Response(null, { status: 404 });
  try {
    const mail = validateMail(await readJson(request));
    const raw = buildMime(mail);
    try { await env.EMAIL.send(makeMessage(mail.from.address, mail.to, raw)); }
    catch (error) { throw bindingError(error); }
    return Response.json({ ok: true });
  } catch (error) {
    const failure = error instanceof RelayError ? error : new RelayError("INTERNAL_ERROR", "Unable to process the relay request; try again later.", 500);
    return Response.json({ ok: false, error: { code: failure.code, message: failure.message } }, { status: failure.status });
  }
}
