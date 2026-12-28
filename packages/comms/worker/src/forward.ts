import PostalMime from "postal-mime";

export interface Env { COMMS_URL: string; COMMS_INBOUND_TOKEN: string }
// A structural subset keeps tests independent of the Workers runtime.
export interface IncomingEmail {
  from: string; to: string; rawSize: number; raw: ReadableStream<Uint8Array>;
  setReject(reason: string): void;
}
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export const MAX_RAW_BYTES = 5 * 1024 * 1024;

async function readRaw(message: IncomingEmail) {
  const reader = message.raw.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RAW_BYTES) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

function base64(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(binary);
}

/** setReject is permanent (Workers API and workers-types). Reject only bad input;
 * reject the handler promise on operational failures so Email Routing sees a failed
 * invocation. There is no temporary-reject method or SMTP status argument.
 * https://developers.cloudflare.com/email-service/api/route-emails/email-handler/
 * The platform's retry cadence / SMTP behavior must be verified after deployment.
 */
export async function forwardEmail(message: IncomingEmail, env: Env, fetch: Fetch = globalThis.fetch) {
  if (message.rawSize > MAX_RAW_BYTES) { message.setReject("Email exceeds the 5 MiB limit."); return; }
  try {
    const raw = await readRaw(message);
    if (!raw) { message.setReject("Email exceeds the 5 MiB limit."); return; }
    const email = await PostalMime.parse(raw);
    const header = (name: string) => email.headers.filter(h => h.key.toLowerCase() === name).map(h => h.value).join(" ") || null;
    const response = await fetch(`${env.COMMS_URL.replace(/\/$/, "")}/api/v1/inbound/email`, {
      method: "POST", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${env.COMMS_INBOUND_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        // Envelope addresses are authoritative; MIME headers may name somebody else.
        from: message.from, to: message.to, subject: email.subject ?? "", text: email.text ?? "",
        ...(email.html ? { html: email.html } : {}),
        headers: { "message-id": header("message-id"), "in-reply-to": header("in-reply-to"), references: header("references") },
        raw_base64: base64(raw),
      }),
    });
    if ([400, 413, 422].includes(response.status)) {
      message.setReject("comms rejected the email fields or size; send a smaller valid reply.");
      return;
    }
    if (response.status !== 200) throw new Error("Inbound service unavailable.");
    const result = await response.json() as { ok?: unknown; value?: { accepted?: unknown } } | null;
    if (result?.ok !== true || typeof result.value?.accepted !== "boolean") throw new Error("Invalid inbound acknowledgement.");
  } catch {
    // Discard parser, response and exception text: none may expose mail or tokens.
    throw new Error("Temporary inbound email processing failure.");
  }
}
