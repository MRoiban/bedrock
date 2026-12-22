import { isBase64, isHeaderText, isMimeType, isContentId } from "./mail-rules";
export const MAX_MESSAGE_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS = 32;
const encoder = new TextEncoder();
const CRLF = "\r\n";

export class RelayError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) { super(message); }
}

export interface Attachment {
  content: string; filename: string; type: string; disposition: "attachment" | "inline"; content_id?: string;
}
export interface Mail {
  from: { address: string; name: string }; to: string; subject: string; text: string;
  html?: string; reply_to?: string; message_id: string; headers?: Record<string, string>; attachments: Attachment[];
}

const invalid = (field: string): never => { throw new RelayError("INVALID_ARGS", `Invalid ${field}.`, 400); };
function object(value: unknown, field: string, keys?: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid(field);
  const record = value as Record<string, unknown>;
  if (keys && Object.keys(record).some(key => !keys.includes(key))) return invalid(field);
  return record;
}
function string(value: unknown, field: string, max: number, header = false): string {
  if (typeof value !== "string" || value.length > max || (header && !isHeaderText(value))) return invalid(field);
  return value;
}
function address(value: unknown, field: string) {
  const result = string(value, field, 320, true);
  // One ASCII mailbox, never a display name, recipient list or extra header.
  if (!/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(result)) return invalid(field);
  const [local, domain] = result.split("@");
  if (local!.length > 64 || domain!.length > 253 || domain!.split(".").some(label => !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))) return invalid(field);
  return result;
}

/** Validate every value that can become a MIME header before constructing anything. */
export function validateMail(value: unknown): Mail {
  const mail = object(value, "body", ["from", "to", "subject", "text", "html", "reply_to", "message_id", "headers", "attachments"]);
  const from = object(mail.from, "from", ["address", "name"]);
  const messageId = string(mail.message_id, "message_id", 26, true);
  if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(messageId)) return invalid("message_id");
  const headers: Record<string, string> = {};
  if (mail.headers !== undefined) {
    const values = object(mail.headers, "headers");
    if (Object.keys(values).length > 20) return invalid("headers");
    for (const [key, value] of Object.entries(values)) {
      if (!/^X-Comms-[A-Za-z0-9-]{1,64}$/i.test(key)) return invalid("headers");
      headers[key] = string(value, "headers", 512, true);
    }
  }
  if (mail.attachments !== undefined && !Array.isArray(mail.attachments)) return invalid("attachments");
  const files = (mail.attachments ?? []) as unknown[];
  if (files.length > MAX_ATTACHMENTS) throw new RelayError("E_TOO_MANY_ATTACHMENTS", "At most 32 attachments are allowed.", 400);
  const attachments = files.map((value): Attachment => {
    const file = object(value, "attachment", ["content", "filename", "type", "disposition", "content_id"]);
    const content = string(file.content, "attachment.content", Math.ceil(MAX_MESSAGE_BYTES / 3) * 4);
    if (!isBase64(content)) return invalid("attachment.content");
    const filename = string(file.filename, "attachment.filename", 200, true);
    if (!filename) return invalid("attachment.filename");
    const type = string(file.type ?? "application/octet-stream", "attachment.type", 200, true);
    if (!isMimeType(type)) return invalid("attachment.type");
    const disposition = file.disposition ?? "attachment";
    if (disposition !== "attachment" && disposition !== "inline") return invalid("attachment.disposition");
    const contentId = file.content_id === undefined ? undefined : string(file.content_id, "attachment.content_id", 200, true);
    if (contentId !== undefined && !isContentId(contentId)) return invalid("attachment.content_id");
    if (disposition === "inline" && !contentId) return invalid("attachment.content_id");
    return { content, filename, type, disposition, ...(contentId ? { content_id: contentId } : {}) };
  });
  return {
    from: { address: address(from.address, "from.address"), name: string(from.name, "from.name", 200, true) },
    to: address(mail.to, "to"), subject: string(mail.subject, "subject", 200, true),
    text: string(mail.text, "text", MAX_MESSAGE_BYTES), message_id: messageId,
    ...(mail.html !== undefined ? { html: string(mail.html, "html", MAX_MESSAGE_BYTES) } : {}),
    ...(mail.reply_to !== undefined ? { reply_to: address(mail.reply_to, "reply_to") } : {}),
    headers, attachments,
  };
}

function base64(value: string) {
  const bytes = encoder.encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(binary);
}
const wrap = (value: string) => value.match(/.{1,76}/g)?.join(CRLF) ?? "";
const quote = (value: string) => `"${value.replace(/["\\]/g, "\\$&")}"`;

/** UTF-8 chunks never split a code point; each encoded-word stays below 75 chars. */
function encodedWords(value: string) {
  const chunks: string[] = [];
  let chunk = "", size = 0;
  for (const char of value) {
    const bytes = encoder.encode(char).length;
    if (size + bytes > 42) { chunks.push(chunk); chunk = ""; size = 0; }
    chunk += char; size += bytes;
  }
  if (chunk) chunks.push(chunk);
  return chunks.map(chunk => `=?UTF-8?B?${base64(chunk)}?=`).join(`${CRLF} `);
}
const headerText = (value: string) => /[^\x20-\x7e]/.test(value) || value.length > 68 ? encodedWords(value) : value;

/** RFC 2231 filename continuations preserve Unicode without overlong MIME lines. */
function filenameParams(filename: string) {
  const fallback = filename.replace(/[^\x20-\x7e]/g, "_");
  const pieces = Array.from(encoder.encode(filename), byte => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("").match(/.{1,48}/g)!;
  return `filename=${quote(fallback)};${CRLF} ` + pieces.map((piece, index) => `filename*${index}*=${index === 0 ? "utf-8''" : ""}${piece}`).join(`;${CRLF} `);
}

function bodyPart(type: string, value: string) {
  return `Content-Type: ${type}; charset=utf-8${CRLF}Content-Transfer-Encoding: base64${CRLF}${CRLF}${wrap(base64(value.replace(/\r\n|\r|\n/g, CRLF)))}`;
}
function attachmentPart(file: Attachment) {
  return [`Content-Type: ${file.type}`, `Content-Transfer-Encoding: base64`,
    `Content-Disposition: ${file.disposition};${CRLF} ${filenameParams(file.filename)}`,
    ...(file.content_id ? [`Content-ID: <${file.content_id}>`] : []), "", wrap(file.content)].join(CRLF);
}
function multipart(type: string, parts: string[]) {
  // Base64 bodies cannot contain '-' so the delimiter cannot collide with content.
  const boundary = `comms_${crypto.randomUUID()}`;
  return `Content-Type: multipart/${type}; boundary="${boundary}"${CRLF}${CRLF}` +
    parts.map(part => `--${boundary}${CRLF}${part}${CRLF}`).join("") + `--${boundary}--`;
}

/** mixed > alternative > related, with CID resources attached to the HTML alternative. */
export function buildMime(mail: Mail, now = new Date()) {
  const inline = mail.attachments.filter(file => file.disposition === "inline").map(attachmentPart);
  const attachments = mail.attachments.filter(file => file.disposition !== "inline").map(attachmentPart);
  let body = bodyPart("text/plain", mail.text);
  if (mail.html !== undefined) {
    let html = bodyPart("text/html", mail.html);
    if (inline.length) html = multipart("related", [html, ...inline]);
    body = multipart("alternative", [body, html]);
  } else if (inline.length) body = multipart("related", [body, ...inline]);
  if (attachments.length) body = multipart("mixed", [body, ...attachments]);
  const name = /[^\x20-\x7e]/.test(mail.from.name) || mail.from.name.length > 68 ? encodedWords(mail.from.name) : quote(mail.from.name);
  const domain = mail.from.address.split("@")[1]!.toLowerCase();
  const raw = [
    `From: ${name}${name.length + mail.from.address.length > 65 ? CRLF : ""} <${mail.from.address}>`,
    `To: <${mail.to}>`, `Subject: ${headerText(mail.subject)}`, `Message-ID: <${mail.message_id}@${domain}>`,
    `Date: ${now.toUTCString()}`, "MIME-Version: 1.0",
    ...(mail.reply_to ? [`Reply-To: <${mail.reply_to}>`] : []),
    ...Object.entries(mail.headers ?? {}).map(([key, value]) => `${key}: ${headerText(value)}`), body, "",
  ].join(CRLF);
  if (encoder.encode(raw).byteLength > MAX_MESSAGE_BYTES) throw new RelayError("MESSAGE_TOO_LARGE", "The raw email exceeds 5 MiB including MIME encoding and attachments.", 413);
  return raw;
}
