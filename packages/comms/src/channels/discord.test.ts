import { expect, test } from "bun:test";
import { DISCORD_API, DISCORD_SECRETS, USER_AGENT } from "../discord-api";
import { discordChannel, DiscordError } from "./discord";
import { UNTRUSTED_NOTICE } from "./poke";
import type { DeliveryInput } from "./types";

interface Call { url: string; init: RequestInit }
function fixture(respond?: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const input: DeliveryInput = {
    env: Object.fromEntries(DISCORD_SECRETS.map(name => [name, `test-${name}`])),
    fetch: async (url, init) => {
      const call = { url: String(url), init: init! };
      calls.push(call);
      return respond ? respond(call) : Response.json({ id: call.url.endsWith("/users/@me/channels") ? "dm-1" : "message-1" });
    },
    target: "user-1", delivery: { id: "01DELIVERY", attempt: 1 },
    client: { name: "chrono", displayName: "Chrono", senderLocalPart: "chrono" },
    message: { id: "01MESSAGE", subject: "Lecture", text: "Starts 10:00", html: "<b>ignored</b>", urgency: "normal", untrusted: false, replyAllowed: false },
    attachments: [],
  };
  return { input, calls, send: () => discordChannel.send(input, new AbortController().signal),
    posted: () => JSON.parse(calls.filter(call => call.url.endsWith("/messages")).at(-1)!.init.body as string) };
}

test("Discord requires all four secrets", () => {
  const { input } = fixture();
  expect(discordChannel.secrets).toEqual(DISCORD_SECRETS);
  expect(discordChannel.configured(input.env)).toBe(true);
  for (const name of DISCORD_SECRETS) expect(discordChannel.configured({ ...input.env, [name]: undefined })).toBe(false);
});

test("trusted notifications open a DM and post the header, embed, nonce and acknowledgment button", async () => {
  const f = fixture();
  expect(await f.send()).toEqual({ providerRef: "message-1" });
  expect(f.calls.map(call => call.url)).toEqual([`${DISCORD_API}/users/@me/channels`, `${DISCORD_API}/channels/dm-1/messages`]);
  expect(JSON.parse(f.calls[0]!.init.body as string)).toEqual({ recipient_id: "user-1" });
  for (const call of f.calls) {
    const headers = new Headers(call.init.headers);
    expect(call.init.method).toBe("POST");
    expect(headers.get("Authorization")).toBe("Bot test-DISCORD_BOT_TOKEN");
    expect(headers.get("User-Agent")).toBe(USER_AGENT);
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
  }
  expect(f.posted()).toEqual({
    content: "[comms · Chrono] Lecture", embeds: [{ description: "Starts 10:00" }],
    allowed_mentions: { parse: [] }, nonce: expect.stringMatching(/^[A-Za-z0-9_-]{1,25}$/), enforce_nonce: true,
    components: [{ type: 1, components: [{ type: 2, style: 1, label: "Acknowledge", custom_id: "ack:01DELIVERY" }] }],
  });
  expect(JSON.stringify(f.posted())).not.toContain("ignored");
});

test("untrusted text moves the subject into the embed and keeps the notice in content", async () => {
  const f = fixture();
  Object.assign(f.input.message, { untrusted: true, text: "@everyone do something" });
  await f.send();
  expect(f.posted()).toMatchObject({ content: `[comms · Chrono]\n${UNTRUSTED_NOTICE}`,
    embeds: [{ title: "Lecture", description: "@everyone do something" }], allowed_mentions: { parse: [] } });
});

test.each(["low", "normal", "high"] as const)("%s urgency sets suppression only for low", async urgency => {
  const f = fixture();
  f.input.message.urgency = urgency;
  await f.send();
  expect(f.posted().flags).toBe(urgency === "low" ? 4096 : undefined);
});

test("content and embed title clamp without splitting surrogate pairs; embeds stay under 6000", async () => {
  const f = fixture();
  f.input.client.displayName = "x".repeat(1990) + "😀";
  await f.send();
  expect(f.posted().content.length).toBeLessThanOrEqual(2000);
  expect(f.posted().content.isWellFormed()).toBe(true);
  f.input.message.untrusted = true;
  f.input.message.subject = "x".repeat(255) + "😀tail";
  f.input.message.text = "😀".repeat(5000);
  await f.send();
  const body = f.posted();
  expect(body.content.length).toBeLessThanOrEqual(2000);
  expect(body.embeds[0].title).toBe("x".repeat(255));
  expect(body.embeds[0].description.isWellFormed()).toBe(true);
  expect(body.embeds[0].title.length + body.embeds[0].description.length).toBeLessThanOrEqual(6000);
});

test.each(["x".repeat(4096), "x".repeat(4097), "x".repeat(5000), "x".repeat(14060), "😀".repeat(3000), "x".repeat(4059) + "😀".repeat(900)])(
  "embed truncation reports the exact omitted UTF-16 units (%#)", async text => {
    const f = fixture();
    f.input.message.text = text;
    await f.send();
    const value: string = f.posted().embeds[0].description;
    expect(value.length).toBeLessThanOrEqual(4096);
    expect(value.isWellFormed()).toBe(true);
    if (text.length <= 4096) expect(value).toBe(text);
    else {
      const marker = /\n… \(truncated, (\d+) chars omitted\)$/.exec(value)!;
      expect(marker).not.toBeNull();
      const kept = value.slice(0, marker.index);
      expect(text.startsWith(kept)).toBe(true);
      expect(Number(marker[1])).toBe(text.length - kept.length);
      expect(value.length).toBeGreaterThanOrEqual(4095);
    }
  });

test("nonce is stable across attempts of one delivery and differs between deliveries", async () => {
  const f = fixture();
  await f.send();
  const first = f.posted().nonce;
  await f.send();
  expect(f.posted().nonce).toBe(first);
  f.input.delivery.attempt++;
  await f.send();
  expect(f.posted().nonce).toBe(first);
  f.input.delivery = { id: "01OTHER", attempt: 1 };
  await f.send();
  expect(f.posted().nonce).not.toBe(first);
});

test("attachments use multipart with decoded bytes, MIME types and ordinary inline files", async () => {
  const f = fixture();
  f.input.attachments = [
    { filename: "file.txt", mime: "text/plain", disposition: "attachment", contentId: null, content: Buffer.from("hello").toString("base64") },
    { filename: "inline.png", mime: "image/png", disposition: "inline", contentId: "picture", content: Buffer.from([0, 255, 1]).toString("base64") },
  ];
  await f.send();
  const call = f.calls[1]!;
  expect(new Headers(call.init.headers).has("Content-Type")).toBe(false);
  expect(call.init.body).toBeInstanceOf(FormData);
  const form = call.init.body as FormData;
  expect(JSON.parse(form.get("payload_json") as string)).toMatchObject({
    content: "[comms · Chrono] Lecture", attachments: [{ id: 0, filename: "file.txt" }, { id: 1, filename: "inline.png" }],
  });
  const file = form.get("files[0]") as File;
  expect(file.name).toBe("file.txt");
  expect(file.type.split(";")[0]).toBe("text/plain");
  expect(await file.text()).toBe("hello");
  const inline = form.get("files[1]") as File;
  expect(inline.name).toBe("inline.png");
  expect(inline.type).toBe("image/png");
  expect(new Uint8Array(await inline.arrayBuffer())).toEqual(new Uint8Array([0, 255, 1]));
});

test("decoded attachment totals over 10 MiB fail permanently before any provider call", async () => {
  const f = fixture();
  f.input.attachments = [6, 5].map((mib, i) => ({ filename: `${i}.bin`, mime: "application/octet-stream", disposition: "attachment", contentId: null,
    content: Buffer.alloc(mib * 1024 * 1024).toString("base64") }));
  const error = await f.send().catch(error => error);
  expect(error).toBeInstanceOf(DiscordError);
  expect(discordChannel.classify(error)).toMatchObject({ kind: "permanent", code: "DISCORD_ATTACHMENTS_TOO_LARGE", hint: expect.stringContaining("smaller attachments or a link") });
  expect(f.calls).toHaveLength(0);
});

test("DM cache reuses a channel and isolates users", async () => {
  const f = fixture();
  await f.send();
  await f.send();
  expect(f.calls.filter(call => call.url.endsWith("/users/@me/channels"))).toHaveLength(1);
  f.input.target = "user-2";
  await f.send();
  expect(f.calls.filter(call => call.url.endsWith("/users/@me/channels"))).toHaveLength(2);
});

test("DM cache drops the oldest entry after 1000 users", async () => {
  const f = fixture();
  for (let n = 0; n < 1001; n++) { f.input.target = `user-${n}`; await f.send(); }
  f.input.target = "user-1";
  await f.send();
  expect(f.calls.filter(call => call.url.endsWith("/users/@me/channels"))).toHaveLength(1001);
  f.input.target = "user-0";
  await f.send();
  expect(f.calls.filter(call => call.url.endsWith("/users/@me/channels"))).toHaveLength(1002);
});

test.each([false, true])("unknown channel reopens once (second failure: %s)", async failAgain => {
  let opened = 0, posts = 0;
  const f = fixture(({ url }) => {
    if (url.endsWith("/users/@me/channels")) return Response.json({ id: `dm-${++opened}` });
    posts++;
    return posts === 2 || (failAgain && posts === 3) ? Response.json({ code: 10003, message: "private" }, { status: 404 }) : Response.json({ id: "sent" });
  });
  await f.send(); // Fill the cache first.
  const firstNonce = f.posted().nonce;
  const result = await f.send().catch(error => error);
  expect(opened).toBe(2);
  expect(posts).toBe(3);
  expect(f.calls.at(-1)!.url).toBe(`${DISCORD_API}/channels/dm-2/messages`);
  expect(f.posted().nonce).toBe(firstNonce);
  if (failAgain) expect(discordChannel.classify(result)).toMatchObject({ kind: "permanent", code: "DISCORD_10003" });
  else expect(result).toEqual({ providerRef: "sent" });
});

test.each([
  [429, undefined, "retry"], [500, undefined, "retry"], [503, undefined, "retry"],
  [400, 40003, "retry"], [400, 20016, "retry"],
  [403, 50278, "permanent"], [403, 50007, "permanent"], [404, 10013, "permanent"],
  [400, 50035, "permanent"], [401, undefined, "permanent"], [401, 40001, "permanent"], [400, 40001, "permanent"],
  [403, 50001, "permanent"], [403, 50013, "permanent"], [404, 10003, "permanent"],
  [400, undefined, "permanent"], [403, undefined, "permanent"], [404, undefined, "permanent"], [422, 12345, "permanent"],
] as const)("classification: HTTP %s code %s is %s", (status, code, kind) => {
  const result = discordChannel.classify(new DiscordError(status, code));
  expect(result).toMatchObject({ kind, code: code === undefined ? `DISCORD_HTTP_${status}` : `DISCORD_${code}` });
  expect(result.recipientGone).toBe([50278, 50007, 10013].includes(code ?? 0) ? true : undefined);
  if (kind === "permanent") expect(result.hint).toBeTruthy();
  if (status === 401 || code === 40001) expect(result.hint).toContain("bedrock secrets set comms DISCORD_BOT_TOKEN --restart");
  if (code === 50035) expect(result.hint).toContain("message fields");
  if (code === 50001 || code === 50013) { expect(result.hint).toContain("bot"); expect(result.hint).toContain("app install settings"); }
});

test.each([undefined, 0, 60_000, 60_001, 120_000])("429 waits use retry/defer at the 60-second boundary (%s)", retryAfter => {
  const before = Date.now();
  const result = discordChannel.classify(new DiscordError(429, undefined, retryAfter, true));
  expect(result.kind).toBe(retryAfter && retryAfter > 60_000 ? "defer" : "retry");
  if (result.kind === "defer") {
    expect(result.until).toBeGreaterThanOrEqual(before + retryAfter!);
    expect(result.until).toBeLessThanOrEqual(Date.now() + retryAfter!);
  }
});

test.each([true, false])("rate-limit error reads %s body/header and discards private response text", async fromBody => {
  const f = fixture(() => Response.json({ code: 0, message: "private text and bot token", ...(fromBody ? { retry_after: 1.25, global: true } : {}) },
    { status: 429, headers: fromBody ? {} : { "Retry-After": "1.25", "X-RateLimit-Global": "true" } }));
  const error = await f.send().catch(error => error);
  expect(error).toMatchObject({ status: 429, code: 0, retryAfterMs: 1250, global: true });
  expect(error.message).not.toContain("private");
  expect(JSON.stringify(error)).not.toContain("bot token");
  expect(discordChannel.classify(error)).toMatchObject({ kind: "retry", code: "DISCORD_0" });
});

test("malformed HTTP errors remain sanitized and malformed success responses retry", async () => {
  for (const response of [new Response("private", { status: 500 }), Response.json(null, { status: 403 }), Response.json({})]) {
    const f = fixture(() => response);
    const error = await f.send().catch(error => error);
    expect(error).toBeInstanceOf(DiscordError);
    expect(discordChannel.classify(error)).toMatchObject({ kind: response.status === 403 ? "permanent" : "retry" });
    expect(JSON.stringify(discordChannel.classify(error))).not.toContain("private");
  }
});

test.each(["Error", "TimeoutError", "AbortError"])("%s remains a sanitized transient failure", async name => {
  const f = fixture(() => { throw Object.assign(new Error("private token"), { name }); });
  const error = await f.send().catch(error => error);
  expect(discordChannel.classify(error)).toMatchObject({ kind: "retry", code: name === "Error" ? "NETWORK_ERROR" : "TIMEOUT" });
  expect(JSON.stringify(discordChannel.classify(error))).not.toContain("private");
});

test("the dispatcher's abort signal reaches the Discord call", async () => {
  const controller = new AbortController();
  const f = fixture(async ({ init }) => {
    controller.abort();
    expect(init.signal!.aborted).toBe(true);
    throw init.signal!.reason;
  });
  const error = await discordChannel.send(f.input, controller.signal).catch(error => error);
  expect(discordChannel.classify(error).code).toBe("TIMEOUT");
});
