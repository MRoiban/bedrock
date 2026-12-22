import { mailDomain, type Env } from "../env";
import { ProviderError, transient, type Channel } from "./types";

// Cloudflare Email Service REST. Field names checked against
// https://developers.cloudflare.com/email-service/ (send-emails/rest-api, examples/recipients):
// `from` accepts { address, name }; `reply_to`, `cc`, `bcc` exist; result has
// delivered / queued / permanent_bounces.
const RETRY_CODES = new Set([10002, 10004, 10100]);
const PERMANENT_CODES = new Set([10001, 10101, 10102, 10103, 10105, 10200, 10201, 10202, 10203]);
export const MAX_RECIPIENTS = 50;
export const MAX_MESSAGE_BYTES = 5 * 1024 * 1024;
export const MAX_VERIFIED_MESSAGE_BYTES = 25 * 1024 * 1024;

class ProtocolError extends Error {
  constructor() { super("Cloudflare did not acknowledge this recipient; comms will retry."); }
}

interface CfResponse {
  success?: boolean;
  errors?: { code: number; message: string }[];
  result?: { delivered?: string[]; queued?: string[]; permanent_bounces?: string[] };
}

export const emailTransport = (env: Env) => env.CF_ACCOUNT_ID && env.CF_EMAIL_TOKEN ? "rest" :
  env.COMMS_MAIL_RELAY_URL && env.COMMS_MAIL_RELAY_TOKEN ? "relay" : undefined;

class RelayError extends Error {
  constructor(readonly status: number, readonly code: string) { super(`The mail relay answered ${status} (${code}).`); }
}
const RELAY_HINTS: Record<string, string> = {
  E_RECIPIENT_NOT_ALLOWED: "Verify the address under Email Routing → Destination addresses. External mail needs the REST transport (Cloudflare Workers Paid).",
  E_SENDER_NOT_VERIFIED: "Verify the sender's domain in Email Routing and use a sender address on COMMS_MAIL_DOMAIN.",
  E_SENDER_DOMAIN_NOT_AVAILABLE: "Enable Email Routing on COMMS_MAIL_DOMAIN and check its DNS records.",
  MESSAGE_TOO_LARGE: "Shorten the message or remove attachments; the relay allows 5 MiB of raw MIME including base64 encoding.",
  E_TOO_MANY_ATTACHMENTS: "Remove attachments; Email Routing allows at most 32 attachments.",
  INVALID_ARGS: "Check the sender, recipient and attachment fields; MIME headers must not contain control characters and inline attachments need a content_id.",
  INVALID_JSON: "Send a JSON object matching the Worker's /send contract.",
};

export const nextUtcMidnight = (now = Date.now()) => {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
};

export const emailChannel: Channel = {
  id: "email",
  secrets: ["CF_ACCOUNT_ID", "CF_EMAIL_TOKEN", "COMMS_MAIL_RELAY_URL", "COMMS_MAIL_RELAY_TOKEN"],
  configured: env => !!emailTransport(env),
  async send({ env, fetch, target, client, message, attachments }, signal) {
    const body = {
      from: { address: `${client.senderLocalPart}@${mailDomain(env)}`, name: client.displayName },
      to: target,
      subject: message.subject,
      text: message.text,
      ...(message.replyAllowed ? { reply_to: `${client.name}+${message.id}@${mailDomain(env)}` } : {}),
      ...(message.html ? { html: message.html } : {}),
      ...(attachments.length ? { attachments: attachments.map(file => ({
        content: file.content, filename: file.filename, type: file.mime, disposition: file.disposition,
        ...(file.contentId ? { content_id: file.contentId } : {}),
      })) } : {}),
      headers: { "X-Comms-Message-Id": message.id, "X-Comms-Client": client.name },
    };
    if (emailTransport(env) === "relay") {
      const response = await fetch(`${env.COMMS_MAIL_RELAY_URL!.replace(/\/+$/, "")}/send`, {
        method: "POST", signal,
        headers: { Authorization: `Bearer ${env.COMMS_MAIL_RELAY_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, message_id: message.id }),
      });
      const json = await response.json().catch(() => null) as { ok?: boolean; error?: { code?: unknown } } | null;
      if (!response.ok || json?.ok !== true) {
        const code = json?.error?.code;
        // Never persist arbitrary relay response text: it might contain bodies or credentials.
        throw new RelayError(response.status, typeof code === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : `HTTP_${response.status}`);
      }
      return { providerRef: `<${message.id}@${mailDomain(env).toLowerCase()}>` };
    }
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/email/sending/send`, {
      method: "POST", signal,
      headers: { Authorization: `Bearer ${env.CF_EMAIL_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = await response.json().catch(() => null) as CfResponse | null;
    const errors = Array.isArray(json?.errors) ? json.errors.filter(error => error && Number.isSafeInteger(error.code)) : [];
    if (!response.ok || json?.success === false) {
      if (response.ok && !errors.length) throw new ProtocolError();
      // Inspect only a quota signal, never retain response bodies or exception text.
      const daily = errors.some(error => typeof error.message === "string" && /daily|quota/i.test(error.message));
      throw new ProviderError(response.status, daily ? "daily quota" : "Request failed.", errors.map(error => error.code));
    }
    if (json?.success !== true || !json.result || errors.length) throw new ProtocolError();
    const includesTarget = (addresses: unknown) => Array.isArray(addresses) && addresses.every(address => typeof address === "string")
      && addresses.some(address => address.toLowerCase() === target.toLowerCase());
    if (includesTarget(json.result.permanent_bounces))
      throw new ProviderError(response.status, "The recipient permanently bounced.", [], true);
    // Cloudflare owns queued retries only after acknowledging this target.
    if (!includesTarget(json.result.delivered) && !includesTarget(json.result.queued)) throw new ProtocolError();
    // REST exposes no mail Message-ID; this is a request trace, not a threading id.
    return { providerRef: response.headers.get("cf-ray") ?? undefined };
  },
  classify(error) {
    if (error instanceof RelayError) {
      const detail = { code: `RELAY_${error.code}`, message: error.message };
      if (error.code === "E_DAILY_LIMIT_EXCEEDED") return { ...detail, kind: "defer", until: nextUtcMidnight(), hint: "Wait until the next UTC midnight for Email Routing's daily quota to reset." };
      if (error.status === 429 || error.status >= 500 || error.status < 400) return { ...detail, kind: "retry" };
      const hint = RELAY_HINTS[error.code] ?? (error.status === 404 || error.status === 401 || error.status === 403 ?
        "Check COMMS_MAIL_RELAY_URL and ensure COMMS_MAIL_RELAY_TOKEN matches the Worker's COMMS_RELAY_TOKEN secret." : "Check the relay configuration and message fields before retrying.");
      return { ...detail, kind: "permanent", hint };
    }
    if (error instanceof ProtocolError) return { kind: "retry", code: "CF_PROTOCOL_ERROR", message: error.message };
    if (!(error instanceof ProviderError)) return transient(error);
    if (error.permanent) return { kind: "permanent", code: "PERMANENT_BOUNCE", message: error.message };
    const code = error.codes.length ? `CF_${error.codes[0]}` : `CF_HTTP_${error.status}`;
    // The docs name no distinct daily-quota code; Cloudflare's message text is the only signal.
    if (error.dailyQuota) return { kind: "defer", until: nextUtcMidnight(), code: "CF_DAILY_LIMIT", message: error.message };
    if (error.codes.some(c => RETRY_CODES.has(c)) || error.status === 429 || error.status >= 500) return { kind: "retry", code, message: error.message };
    if (error.codes.some(c => PERMANENT_CODES.has(c))) return { kind: "permanent", code, message: error.message };
    return { kind: "permanent", code, message: error.message };
  },
};
