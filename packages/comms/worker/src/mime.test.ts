import { expect, test } from "bun:test";
import PostalMime from "postal-mime";
import { RelayError, buildMime, MAX_MESSAGE_BYTES, validateMail } from "./mime";

const mail = (over: Record<string, unknown> = {}) => ({
  from: { address: "comms@notify.example.test", name: "Comms" }, to: "owner@example.test",
  subject: "Lecture", text: "Starts 10:00\nRoom 2", message_id: "01K7YYFEP30000000000000000", ...over,
});

test("plain MIME has CRLF, base64 bodies and a stable Message-ID on the sender domain", async () => {
  const raw = buildMime(validateMail(mail({ reply_to: "chrono+01MSG@notify.example.test", headers: { "X-Comms-Client": "chrono" } })), new Date("2026-10-19T09:00:00Z"));
  expect(raw).not.toMatch(/(?<!\r)\n|\r(?!\n)/);
  expect(raw).toContain("Message-ID: <01K7YYFEP30000000000000000@notify.example.test>\r\n");
  expect(raw).toContain("Date: Mon, 19 Oct 2026 09:00:00 GMT\r\n");
  expect(raw).toContain("Content-Transfer-Encoding: base64\r\n");
  expect(raw).not.toContain("multipart/");
  const parsed = await PostalMime.parse(raw);
  expect(parsed.text).toBe("Starts 10:00\r\nRoom 2");
  expect(parsed.replyTo?.[0]).toMatchObject({ address: "chrono+01MSG@notify.example.test" });
  expect(parsed.headers.find(h => h.key === "x-comms-client")?.value).toBe("chrono");
});

test("mixed > alternative > related preserves Unicode, CID images, calendar parameters and attachment bytes", async () => {
  const subject = "Réunion 🗓️ ".repeat(12), name = "Chrono · École";
  const filename = 'invitation "café" 🗓️.ics', image = Buffer.from([0, 1, 255, 200, 23]);
  const ics = "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nEND:VCALENDAR\r\n";
  const raw = buildMime(validateMail(mail({ from: { address: "chrono@notify.example.test", name }, subject,
    text: "Café ☕\nÀ demain", html: '<p>Café ☕<img src="cid:logo"></p>', attachments: [
      { filename, type: "text/calendar; method=REQUEST", content: Buffer.from(ics).toString("base64") },
      { filename: "logo.png", type: "image/png", disposition: "inline", content_id: "logo", content: image.toString("base64") },
    ] })));
  expect(raw.indexOf("multipart/mixed")).toBeLessThan(raw.indexOf("multipart/alternative"));
  expect(raw.indexOf("multipart/alternative")).toBeLessThan(raw.indexOf("multipart/related"));
  expect(raw.match(/=\?UTF-8\?B\?[^?]+\?=/g)!.every(word => word.length <= 75)).toBe(true);
  expect(raw).not.toMatch(/[^\x00-\x7f]/);
  expect(raw).not.toMatch(/(?<!\r)\n|\r(?!\n)/);
  const parsed = await PostalMime.parse(raw);
  expect(parsed.subject).toBe(subject);
  expect(parsed.from).toMatchObject({ name, address: "chrono@notify.example.test" });
  expect(parsed.text).toBe("Café ☕\r\nÀ demain");
  expect(parsed.html).toBe('<p>Café ☕<img src="cid:logo"></p>');
  expect(parsed.attachments).toHaveLength(2);
  const calendar = parsed.attachments.find(file => file.mimeType === "text/calendar")!;
  expect(calendar.filename).toBe(filename);
  // postal-mime normalizes text/calendar newlines; the transmitted attachment keeps its bytes.
  expect(new TextDecoder().decode(calendar.content as ArrayBuffer)).toBe(ics.replace(/\r\n/g, "\n"));
  const calendarPart = raw.split("Content-Type: text/calendar; method=REQUEST\r\n")[1]!.split("\r\n--")[0]!;
  expect(Buffer.from(calendarPart.split("\r\n\r\n")[1]!.replace(/\r\n/g, ""), "base64").toString()).toBe(ics);
  expect(raw).toContain("Content-Type: text/calendar; method=REQUEST\r\n");
  const logo = parsed.attachments.find(file => file.filename === "logo.png")!;
  expect(logo).toMatchObject({ disposition: "inline", contentId: "<logo>", related: true });
  expect(Buffer.from(logo.content as ArrayBuffer)).toEqual(image);
});

test("attachments wrap at 76 characters; inline resources work without HTML", async () => {
  const content = Buffer.alloc(1000, 42).toString("base64");
  const raw = buildMime(validateMail(mail({ attachments: [{ filename: "file.bin", content, disposition: "inline", content_id: "file" }] })));
  expect(raw).toContain("multipart/related");
  const parsed = await PostalMime.parse(raw);
  expect(Buffer.from(parsed.attachments[0]!.content as ArrayBuffer)).toEqual(Buffer.alloc(1000, 42));
  expect(raw.split("\r\n").filter(line => /^[A-Za-z0-9+/=]+$/.test(line)).every(line => line.length <= 76)).toBe(true);
});

test("validation rejects header injection, arbitrary headers, malformed attachments and mailbox lists", () => {
  for (const over of [
    { subject: "Hello\r\nBcc: victim@example.test" }, { subject: "Hi\u0000" },
    { from: { address: "bad@example.test\nBcc: victim@example.test", name: "Comms" } },
    { from: { address: "comms@notify.example.test", name: "Comms\r\nInjected: yes" } },
    { to: "a@example.test,b@example.test" }, { to: "a@bad..example.test" }, { reply_to: "hello@example.test\n" },
    { message_id: "not-a-ulid" }, { headers: { Bcc: "victim@example.test" } },
    { headers: { "X-Comms-Test\nInjected": "yes" } }, { headers: { "X-Comms-Test": "yes\r\nInjected: true" } },
    { text: 12 }, { html: null }, { extra: true }, { attachments: {} },
    { attachments: [{ filename: "f", content: "%%%=" }] }, { attachments: [{ filename: "f", content: "a===" }] },
    { attachments: [{ filename: "f", content: "a" }] },
    { attachments: [{ filename: "f", content: "", type: "text/plain\r\nInjected: true" }] },
    { attachments: [{ filename: "f\nInjected: yes", content: "" }] },
    { attachments: [{ filename: "f", content: "", disposition: "inline" }] },
    { attachments: [{ filename: "f", content: "", content_id: "<bad>" }] },
  ]) expect(() => validateMail(mail(over))).toThrow("Invalid");
});

test("enforces attachment count and final raw MIME limit including base64 overhead", () => {
  expect(() => validateMail(mail({ attachments: Array.from({ length: 33 }, () => ({ filename: "f", content: "" })) }))).toThrow("32 attachments");
  expect(() => buildMime(validateMail(mail({ text: "x".repeat(4 * 1024 * 1024) })))).toThrow("5 MiB");
  expect(buildMime(validateMail(mail({ text: "x".repeat(3.5 * 1024 * 1024) }))).length).toBeLessThan(MAX_MESSAGE_BYTES);
  expect(buildMime(validateMail(mail({ attachments: [{ filename: "f", content: "" }] })))).toContain('filename="f"');
});

test("shared validation rejects noncanonical base64 and malformed MIME parameters", () => {
  const base = { from: { address: "comms@notify.example.test", name: "Comms" }, to: "owner@example.test", subject: "Fixture", text: "Fixture", message_id: "01K7YYFEP30000000000000000" };
  for (const content of ["A", "AA", "AAA", "AB==", "AAB=", "AA==\n", "AA =="])
    expect(() => validateMail({ ...base, attachments: [{ filename: "x", content }] })).toThrow(RelayError);
  for (const type of ["bad", "text/plain;invalid", 'text/plain; name="unclosed', "text/plain;name=<bad>"])
    expect(() => validateMail({ ...base, attachments: [{ filename: "x", content: "AA==", type }] })).toThrow(RelayError);
  expect(validateMail({ ...base, attachments: [{ filename: "x", content: "AA==", type: 'text/plain; charset="utf-8"' }] }).attachments[0]!.type).toBe('text/plain; charset="utf-8"');
});
