import { expect, test } from "bun:test";
import { forwardEmail, MAX_RAW_BYTES, type IncomingEmail } from "./forward";

const env = { COMMS_URL: "https://comms.example.test/", COMMS_INBOUND_TOKEN: "brk_worker_test" };
const mime = ["From: Different <header@example.test>", "To: header-recipient@example.test", "Subject: Re: Lecture",
  "Message-ID: <reply@example.test>", "In-Reply-To: <original@example.test>", "References: <older@example.test> <original@example.test>",
  "MIME-Version: 1.0", 'Content-Type: multipart/alternative; boundary="reply"', "", "--reply", "Content-Type: text/plain; charset=utf-8", "",
  "I'll be there.", "--reply", "Content-Type: text/html; charset=utf-8", "", "<p>I'll be there.</p>", "--reply--", ""].join("\r\n");

function incoming(raw = new TextEncoder().encode(mime), rawSize = raw.byteLength) {
  const rejects: string[] = [];
  const message: IncomingEmail = { from: "owner@example.test", to: "chrono+01MSG@notify.example.test", rawSize,
    raw: new ReadableStream({ start(controller) { controller.enqueue(raw); controller.close(); } }),
    setReject: reason => { rejects.push(reason); },
  };
  return { message, rejects };
}

test("parses MIME and forwards envelope addresses, threading headers and exact raw bytes", async () => {
  const { message, rejects } = incoming();
  const calls: { url: string; init: RequestInit }[] = [];
  await forwardEmail(message, env, async (url, init) => {
    calls.push({ url, init });
    return Response.json({ ok: true, value: { accepted: true } });
  });
  expect(rejects).toEqual([]);
  expect(calls).toHaveLength(1);
  const { url, init } = calls[0]!;
  expect(url).toBe("https://comms.example.test/api/v1/inbound/email");
  expect(init.method).toBe("POST");
  expect(init.headers).toEqual({ Authorization: "Bearer brk_worker_test", "Content-Type": "application/json" });
  expect(JSON.parse(String(init.body))).toEqual({ from: message.from, to: message.to, subject: "Re: Lecture",
      text: "I'll be there.\n", html: "<p>I'll be there.</p>\n", headers: { "message-id": "<reply@example.test>",
        "in-reply-to": "<original@example.test>", references: "<older@example.test> <original@example.test>" },
      raw_base64: Buffer.from(mime).toString("base64"),
  });
});

test("rejects declared and streamed mail above 5 MiB before forwarding", async () => {
  for (const item of [incoming(undefined, MAX_RAW_BYTES + 1), incoming(new Uint8Array(MAX_RAW_BYTES + 1), 0)]) {
    let calls = 0;
    await forwardEmail(item.message, env, async () => { calls++; return new Response(); });
    expect(calls).toBe(0);
    expect(item.rejects).toEqual(["Email exceeds the 5 MiB limit."]);
  }
});

test("transient HTTP, network and stream failures reject the handler without a permanent SMTP reject", async () => {
  for (const fetch of [
    ...[401, 403, 404, 408, 429, 500, 503].map(status => async () => new Response("private error", { status })),
    async () => { throw new Error("private error"); },
  ]) {
    const { message, rejects } = incoming();
    await expect(forwardEmail(message, env, fetch)).rejects.toThrow("Temporary inbound email processing failure.");
    expect(rejects).toEqual([]);
  }
  const { message, rejects } = incoming();
  message.raw = new ReadableStream({ start(controller) { controller.error(new Error("private stream error")); } });
  await expect(forwardEmail(message, env, async () => new Response())).rejects.toThrow("Temporary inbound email processing failure.");
  expect(rejects).toEqual([]);
});

test("validation failures alone produce a permanent SMTP reject", async () => {
  for (const status of [400, 413, 422]) {
    const { message, rejects } = incoming();
    await forwardEmail(message, env, async () => new Response("private error", { status }));
    expect(rejects).toEqual(["comms rejected the email fields or size; send a smaller valid reply."]);
  }
});

test("only an explicit boolean ingestion acknowledgement completes successfully", async () => {
  for (const response of [new Response("not JSON"), ...[null, {}, [], { ok: true }, { ok: false },
    { ok: true, value: {} }, { ok: true, value: { accepted: "true" } }].map(value => Response.json(value)),
    Response.json({ ok: true, value: { accepted: true } }, { status: 202 })]) {
    const { message, rejects } = incoming();
    await expect(forwardEmail(message, env, async () => response)).rejects.toThrow("Temporary inbound email processing failure.");
    expect(rejects).toEqual([]);
  }
});

test("a 2xx spam drop is not bounced", async () => {
  const { message, rejects } = incoming();
  await forwardEmail(message, env, async () => Response.json({ ok: true, value: { accepted: false } }));
  expect(rejects).toEqual([]);
});
