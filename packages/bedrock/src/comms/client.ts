/** Copy this file into another pebble, or import it directly. Only Web APIs are used. */
export type Channel = "email" | "poke" | "ntfy" | "discord" | "log";
export type Urgency = "low" | "normal" | "high";
export type MessageStatus = "queued" | "partial" | "sent" | "failed";
export type DeliveryStatus = "queued" | "sending" | "sent" | "deferred" | "failed" | "suppressed";

export interface Attachment {
  filename: string;
  content: string; // Base64; use attachment() for bytes or UTF-8 text.
  type?: string;
  disposition?: "attachment" | "inline";
  content_id?: string;
}

/** Limits are enforced by comms; unknown fields are rejected. See docs/agents.md. */
export interface SendInput {
  to: string[]; // 1–50 destination ids or opted-in external email addresses.
  subject: string; // 1–200 characters.
  text: string; // Nonempty, at most 100 KiB of UTF-8.
  html?: string | null; // At most 500 KiB of UTF-8.
  urgency?: Urgency;
  channels?: Channel[] | null; // Nonempty when supplied; null chooses by urgency.
  idempotency_key: string; // 1–256 characters, unique per client and message.
  untrusted?: boolean;
  reply_allowed?: boolean;
  attachments?: Attachment[]; // At most 20 files, 4 MiB total decoded.
  metadata?: Record<string, unknown> | null;
  wait_ms?: number; // Integer, 0–15000.
}

export interface DeliveryError { code: string; message: string; hint?: string }
export interface SendDelivery { channel: Channel; target: string; status: DeliveryStatus; error?: DeliveryError }
export interface SendResult { id: string; status: MessageStatus; deliveries: SendDelivery[]; duplicate: boolean }
export interface Delivery {
  id: string;
  channel: Channel;
  target: string;
  status: DeliveryStatus;
  attempts: number;
  next_attempt_at: number;
  sent_at: number | null;
  acknowledged_at: number | null;
  provider_ref: string | null;
  last_error: (DeliveryError & { at: number }) | null;
}
export interface MessageSummary {
  id: string;
  client: string;
  status: MessageStatus;
  to: string[];
  subject: string;
  urgency: Urgency;
  channels_requested: Channel[] | null;
  untrusted: boolean;
  reply_allowed: boolean;
  idempotency_key: string;
  metadata: Record<string, unknown> | null;
  created_at: number; // All timestamps are epoch milliseconds.
  body_purged_at: number | null;
  deliveries: Delivery[];
}
export interface StoredAttachment {
  file_id: string;
  filename: string;
  type: string;
  disposition: "attachment" | "inline";
  content_id: string | null;
}
export interface Message extends MessageSummary {
  text: string | null; // Retention can purge bodies and attachments.
  html: string | null;
  attachments: StoredAttachment[];
}
export interface MessagesOptions { status?: MessageStatus; limit?: number; cursor?: string }
export interface MessagesResult { messages: MessageSummary[]; next_cursor: string | null }
export interface Destination { id: string; label: string; channels: Channel[] }
export interface DestinationsResult { destinations: Destination[] }
export interface InboundOptions { cursor?: string }
export interface InboundReply {
  id: string;
  message_id: string | null;
  channel: "email";
  from: string;
  subject: string;
  text: string;
  received_at: number;
}
export interface InboundAck {
  id: string;
  kind: "ack";
  channel: "discord";
  message_id: string;
  delivery_id: string;
  destination: string;
  acknowledged_at: number;
}
export interface InboundResult { replies: InboundReply[]; acks: InboundAck[]; next_cursor: string | null }
export interface CommsErrorBody {
  code: string;
  message: string;
  hint: string;
  retry_after_ms?: number;
  message_id?: string;
  [field: string]: unknown;
}
export type CommsEnvelope<T> = { ok: true; value: T } | { ok: false; error: CommsErrorBody };
export type CommsFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export interface CallOptions { timeoutMs?: number; signal?: AbortSignal }
export interface CommsOptions extends CallOptions { url: string | URL; token: string; fetch?: CommsFetch }
export interface CommsClient {
  send(input: SendInput, options?: CallOptions): Promise<SendResult>;
  message(id: string, options?: CallOptions): Promise<Message>;
  messages(filters?: MessagesOptions, options?: CallOptions): Promise<MessagesResult>;
  destinations(options?: CallOptions): Promise<DestinationsResult>;
  inbound(filters?: InboundOptions, options?: CallOptions): Promise<InboundResult>;
}

/** status is 0 when no HTTP response arrived. Unknown server fields survive in extra. */
export class CommsError extends Error {
  readonly retryAfterMs?: number;
  readonly messageId?: string;
  constructor(
    readonly code: string,
    message: string,
    readonly hint: string,
    readonly status = 0,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "CommsError";
    if (typeof extra.retry_after_ms === "number") this.retryAfterMs = extra.retry_after_ms;
    if (typeof extra.message_id === "string") this.messageId = extra.message_id;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Sends once. After a timeout, retry the identical payload with the same idempotency key. */
export function createComms(options: CommsOptions): CommsClient {
  const base = String(options.url).replace(/\/+$/, "");
  const fetch = options.fetch ?? globalThis.fetch;
  async function request<T>(path: string, input?: SendInput, query?: MessagesOptions | InboundOptions, call: CallOptions = {}): Promise<T> {
    const url = new URL(`${base}/api/v1/${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    // Serialize before the network try/catch: invalid local JSON is not a network failure.
    const body = input === undefined ? undefined : JSON.stringify(input);
    const timeoutMs = call.timeoutMs ?? options.timeoutMs ?? 15_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new RangeError("timeoutMs must be an integer from 1 to 2147483647.");
    let responseStatus = 0;
    const timeoutReason = new DOMException("comms timeout", "TimeoutError");
    const timeout = new AbortController();
    const signal = AbortSignal.any([timeout.signal, ...[options.signal, call.signal].filter((value): value is AbortSignal => !!value)]);
    const timer = setTimeout(() => timeout.abort(timeoutReason), timeoutMs);
    const interrupted = () => new CommsError(signal.reason === timeoutReason ? "TIMEOUT" : "ABORTED", signal.reason === timeoutReason ? "comms request timed out." : "comms request was aborted.", "The send may have committed. Retry the identical payload with the same idempotency key.", responseStatus);
    try {
      let response: Response;
      try {
        if (signal.aborted) throw interrupted();
        response = await fetch(url, {
          method: input === undefined ? "GET" : "POST",
          headers: { Authorization: `Bearer ${options.token}`, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          signal,
          credentials: "omit", // Session cookies would override bearer authentication in Bedrock.
          ...(body === undefined ? {} : { body }),
        });
        responseStatus = response.status;
      } catch {
        if (signal.aborted) throw interrupted();
        throw new CommsError("NETWORK_ERROR", "Could not reach comms.", "Check the URL and connection, then retry with the same idempotency key.");
      }
      const badResponse = () => new CommsError("BAD_RESPONSE", "comms returned an invalid response.", "Check COMMS_URL and the server or proxy, then retry with the same idempotency key.", response.status);
      let envelope: unknown;
      try { envelope = await response.json(); } catch { if (signal.aborted) throw interrupted(); throw badResponse(); }
      if (!isObject(envelope)) throw badResponse();
      if (envelope.ok === false && isObject(envelope.error)) {
        const { code, message, hint, ...extra } = envelope.error;
        if (typeof code !== "string" || typeof message !== "string" || typeof hint !== "string") throw badResponse();
        throw new CommsError(code, message, hint, response.status, extra);
      }
      if (!response.ok || envelope.ok !== true || !("value" in envelope)) throw badResponse();
      return envelope.value as T;
    } finally { clearTimeout(timer); }
  }
  return {
    send: (input, call) => request<SendResult>("messages", input, undefined, call),
    message: (id, call) => request<Message>(`messages/${encodeURIComponent(id)}`, undefined, undefined, call),
    messages: (filters, call) => request<MessagesResult>("messages", undefined, filters, call),
    destinations: call => request<DestinationsResult>("destinations", undefined, undefined, call),
    inbound: (filters, call) => request<InboundResult>("inbound", undefined, filters, call),
  };
}

/** Strings are UTF-8 text, never pre-encoded base64. Byte views retain their offsets. */
export function attachment(filename: string, content: Uint8Array | ArrayBuffer | string, type = "application/octet-stream"): Attachment {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content)
    : content instanceof Uint8Array ? content : new Uint8Array(content);
  let binary = "";
  // Chunking avoids the argument limit of spreading a whole attachment into fromCharCode.
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { filename, type, content: btoa(binary) };
}

export type IdempotencyPart = string | number;
/** Encode what makes a message unique: chrono:reminder:<eventId>:<fireAt ISO>.
 * Escaping each part avoids collisions with the ':' separator. Never truncate a key. */
export function idempotencyKey(...parts: IdempotencyPart[]): string {
  const key = parts.map(part => encodeURIComponent(String(part))).join(":");
  if (!key.length || key.length > 256) throw new RangeError("Idempotency keys must be 1–256 characters; use hashKey() for long inputs.");
  return key;
}

/** SHA-256 of a JSON array preserves part boundaries; returns a 71-character key. */
export async function hashKey(...parts: IdempotencyPart[]): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts.map(String))));
  return `sha256:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")}`;
}
