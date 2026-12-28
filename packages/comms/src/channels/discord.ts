import { DISCORD_SECRETS, DISCORD_TIMEOUT_MS, discordBot, discordConfigured } from "../discord-api";
import { UNTRUSTED_NOTICE } from "./poke";
import { transient, type Channel, type DeliveryInput, type FetchFn } from "./types";

/** Only classification signals survive; Discord's message text can contain private input. */
export class DiscordError extends Error {
  constructor(readonly status: number, readonly code?: number | "ATTACHMENTS_TOO_LARGE", readonly retryAfterMs?: number, readonly global = false) {
    super(`Discord answered HTTP ${status}.`);
    this.name = "DiscordError";
  }
}

const MAX_ATTACHMENTS = 10 * 1024 * 1024;
const MAX_CACHED_DMS = 1000;
// Isolate transports (including independent test runtimes) without retaining credentials.
const dmCaches = new WeakMap<FetchFn, Map<string, string>>();

/** Discord limits use UTF-16 units. Keep an astral character whole at the boundary. */
function prefix(text: string, limit: number) {
  let end = Math.min(text.length, limit);
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end] ?? "")) end--;
  return text.slice(0, end);
}

function description(text: string) {
  if (text.length <= 4096) return text;
  let kept = prefix(text, 4096);
  for (;;) {
    const marker = `\n… (truncated, ${text.length - kept.length} chars omitted)`;
    const next = prefix(text, 4096 - marker.length);
    if (next.length === kept.length) return kept + marker;
    kept = next;
  }
}

function payload({ client, message, delivery }: DeliveryInput) {
  const header = `[comms · ${client.displayName}]`;
  return {
    content: prefix(message.untrusted ? `${header}\n${UNTRUSTED_NOTICE}` : `${header} ${message.subject}`, 2000),
    // The only text fields are description (4096) and optional title (256): <6000 total.
    embeds: [{ ...(message.untrusted ? { title: prefix(message.subject, 256) } : {}), description: description(message.text) }],
    allowed_mentions: { parse: [] },
    ...(message.urgency === "low" ? { flags: 4096 } : {}),
    // Per delivery, not per attempt: a retry after a send that timed out but landed returns the original message.
    nonce: new Bun.CryptoHasher("sha256").update(delivery.id).digest().toString("base64url").slice(0, 25),
    enforce_nonce: true,
    components: [{ type: 1, components: [{ type: 2, style: 1, label: "Acknowledge", custom_id: `ack:${delivery.id}` }] }],
  };
}

async function request(input: DeliveryInput, signal: AbortSignal, path: string, body: string | FormData) {
  const response = await discordBot(input.fetch, input.env, path, {
    method: "POST", body, ...(typeof body === "string" ? { headers: { "Content-Type": "application/json" } } : {}),
  }, AbortSignal.any([signal, AbortSignal.timeout(DISCORD_TIMEOUT_MS)]));
  const json: unknown = await response.json().catch(() => null);
  const data = json && typeof json === "object" ? json as Record<string, unknown> : {};
  if (!response.ok) {
    const header = response.headers.get("Retry-After");
    const seconds = typeof data.retry_after === "number" ? data.retry_after : header === null ? NaN : Number(header);
    const retryAfterMs = Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : undefined;
    throw new DiscordError(response.status, typeof data.code === "number" && Number.isInteger(data.code) ? data.code : undefined,
      retryAfterMs, data.global === true || response.headers.get("X-RateLimit-Global") === "true");
  }
  if (typeof data.id !== "string" || !data.id) throw new DiscordError(502);
  return data.id;
}

export const discordChannel: Channel = {
  id: "discord",
  secrets: DISCORD_SECRETS,
  configured: discordConfigured,
  async send(input, signal) {
    const files = input.attachments.map(file => ({ ...file, bytes: Buffer.from(file.content, "base64") }));
    if (files.reduce((total, file) => total + file.bytes.length, 0) > MAX_ATTACHMENTS) throw new DiscordError(413, "ATTACHMENTS_TOO_LARGE");
    const json = payload(input);
    let body: string | FormData = JSON.stringify(json);
    if (files.length) {
      const form = new FormData();
      form.set("payload_json", JSON.stringify({ ...json, attachments: files.map((file, id) => ({ id, filename: file.filename })) }));
      files.forEach((file, id) => form.set(`files[${id}]`, new Blob([Uint8Array.from(file.bytes)], { type: file.mime }), file.filename));
      body = form;
    }
    let cache = dmCaches.get(input.fetch);
    if (!cache) { cache = new Map(); dmCaches.set(input.fetch, cache); }
    const open = async () => {
      const id = await request(input, signal, "/users/@me/channels", JSON.stringify({ recipient_id: input.target }));
      cache.set(input.target, id);
      if (cache.size > MAX_CACHED_DMS) cache.delete(cache.keys().next().value!);
      return id;
    };
    const post = async (channel: string) => {
      try { return await request(input, signal, `/channels/${channel}/messages`, body); }
      catch (error) {
        if (error instanceof DiscordError && error.code === 10003) cache.delete(input.target);
        throw error;
      }
    };
    const channel = cache.get(input.target) ?? await open();
    try { return { providerRef: await post(channel) }; }
    catch (error) {
      if (!(error instanceof DiscordError) || error.code !== 10003) throw error;
      return { providerRef: await post(await open()) };
    }
  },
  classify(error) {
    if (!(error instanceof DiscordError)) return transient(error);
    const code = error.code === undefined ? `DISCORD_HTTP_${error.status}` : `DISCORD_${error.code}`;
    const base = { code, message: error.message };
    if (error.code === "ATTACHMENTS_TOO_LARGE") return { ...base, kind: "permanent",
      message: "Discord attachments exceed the 10 MiB limit.", hint: "Send smaller attachments or a link." };
    if (error.status === 401 || error.code === 40001) return { ...base, kind: "permanent",
      hint: "Update DISCORD_BOT_TOKEN with `bedrock secrets set comms DISCORD_BOT_TOKEN --restart`." };
    if ([50278, 50007, 10013].includes(error.code as number)) return { ...base, kind: "permanent", recipientGone: true,
      message: "The person cannot receive Discord DMs from Comms (app removed, DMs closed or unknown user).",
      hint: "Ask the person to reconnect Discord using a new invitation link." };
    if (error.code === 50035) return { ...base, kind: "permanent", hint: "Check the message fields against Discord's limits before retrying." };
    if (error.code === 10003) return { ...base, kind: "permanent", hint: "Ask the person to reconnect Discord; the DM channel is no longer available." };
    if (error.code === 50001 || error.code === 50013) return { ...base, kind: "permanent",
      hint: "Check the bot's access and permissions and the Discord app install settings, then retry." };
    if (error.status === 429) return error.retryAfterMs && error.retryAfterMs > 60_000 ?
      { ...base, kind: "defer", until: Date.now() + error.retryAfterMs } : { ...base, kind: "retry" };
    if (error.status >= 500 || error.code === 40003 || error.code === 20016) return { ...base, kind: "retry" };
    return { ...base, kind: "permanent", hint: "Check the Discord app configuration and message fields before retrying." };
  },
};
