import { expect, test } from "bun:test";
import { backoff, BACKOFF_MS } from "./dispatcher";
import { ulid } from "./ids";
import { deriveStatus, parse, prepare, sendSchema } from "./messages";

const base = { to: ["me"], subject: "Hi", text: "Body", idempotency_key: "k1" };

test("message status derives from deliveries", () => {
  expect(deriveStatus(["queued", "sent"])).toBe("queued");
  expect(deriveStatus(["sent", "sent"])).toBe("sent");
  expect(deriveStatus(["sent", "failed"])).toBe("partial");
  expect(deriveStatus(["failed"])).toBe("failed");
  expect(deriveStatus(["sent", "suppressed"])).toBe("sent");
  expect(deriveStatus(["deferred"])).toBe("queued");
});

test("payload hash ignores wait_ms and key order but not content", () => {
  const a = prepare(parse(sendSchema, { ...base, wait_ms: 100, metadata: { a: 1, b: 2 } }));
  const b = prepare(parse(sendSchema, { ...base, metadata: { b: 2, a: 1 } }));
  const c = prepare(parse(sendSchema, { ...base, text: "Other" }));
  expect(a.payloadHash).toBe(b.payloadHash);
  expect(a.payloadHash).not.toBe(c.payloadHash);
});

test("validation is strict and names the field", () => {
  expect(() => parse(sendSchema, { ...base, body: "typo" })).toThrow(expect.objectContaining({ code: "INVALID_ARGS" }));
  expect(() => parse(sendSchema, { ...base, subject: "x".repeat(201) })).toThrow(/subject/);
  expect(() => parse(sendSchema, { ...base, wait_ms: 15_001 })).toThrow(/wait_ms/);
  expect(parse(sendSchema, base)).toMatchObject({ urgency: "normal", channels: null, html: null, attachments: [], wait_ms: 0 });
});

test("attachments over 4 MiB are rejected before any slot", () => {
  const content = Buffer.alloc(4 * 1024 * 1024 + 1).toString("base64");
  expect(() => prepare(parse(sendSchema, { ...base, attachments: [{ filename: "big.bin", content }] }))).toThrow(expect.objectContaining({ code: "MESSAGE_TOO_LARGE" }));
});

test("backoff follows the schedule with bounded jitter", () => {
  expect(backoff(1, () => 0)).toBe(BACKOFF_MS[0]!);
  expect(backoff(2, () => 1)).toBe(Math.round(BACKOFF_MS[1]! * 1.2));
  expect(backoff(10, () => 0)).toBe(BACKOFF_MS.at(-1)!);
});

test("ulids sort in creation order within one millisecond", () => {
  const ids = Array.from({ length: 50 }, () => ulid(1_700_000_000_000));
  expect([...ids].sort()).toEqual(ids);
  expect(new Set(ids).size).toBe(50);
});

test("metadata must be a plain JSON object and preserves all reserved keys", () => {
  for (const metadata of [[], ["x"], "x", 1, new Date(), { nested: undefined }, { nested: Infinity }])
    expect(() => parse(sendSchema, { ...base, metadata })).toThrow(/metadata/);
  const metadata = JSON.parse('{"constructor":1,"__proto__":{"x":2},"prototype":3,"nested":{"__proto__":4}}');
  const parsed = parse(sendSchema, { ...base, metadata });
  expect(parsed.metadata).toEqual(metadata);
  expect(Object.hasOwn(parsed.metadata!, "__proto__")).toBe(true);
  expect(prepare(parsed).payloadHash).not.toBe(prepare(parse(sendSchema, { ...base, metadata: { prototype: 3 } })).payloadHash);
});

test("attachment base64 requires canonical padding and rejects all whitespace", () => {
  for (const content of ["A", "AA", "AAA", "A===", "====", "AA=A", "AA==\n", "AA ==", "AA==\t", "AB==", "AAB=", "%%%"])
    expect(() => parse(sendSchema, { ...base, attachments: [{ filename: "x", content }] })).toThrow(/attachments.0.content/);
  for (const content of ["", "AA==", "AAA=", "AAAA", Buffer.from([0, 255, 1, 2, 3]).toString("base64")]) {
    const { files } = prepare(parse(sendSchema, { ...base, attachments: [{ filename: "x", content }] }));
    expect(Buffer.from(files[0]!.bytes).toString("base64")).toBe(content);
  }
});

test("public header and attachment validation matches the relay", () => {
  for (const char of ["\r", "\n", "\0", "\t", "\x7f"]) {
    expect(() => parse(sendSchema, { ...base, subject: `Subject${char}` })).toThrow(/subject/);
    expect(() => parse(sendSchema, { ...base, attachments: [{ filename: `${char}x`, content: "AA==" }] })).toThrow(/filename/);
  }
  for (const over of [{ type: "bad" }, { type: "text/plain;invalid" }, { type: "text/plain; name=\"unclosed" }, { type: "text/plain\r\nBcc: x" }, { disposition: "inline" }, { content_id: "<bad>" }, { content_id: "" }])
    expect(() => parse(sendSchema, { ...base, attachments: [{ filename: "x", content: "AA==", ...over }] })).toThrow(/attachments/);
  expect(parse(sendSchema, { ...base, attachments: [{ filename: "été.ics", content: "AA==", type: "text/calendar; method=REQUEST", disposition: "inline", content_id: "event@example.test" }] }).attachments[0]!.type).toBe("text/calendar; method=REQUEST");
  try { parse(sendSchema, { ...base, subject: "x".repeat(201) }); }
  catch (error) { const hint = (error as Error & { hint: string }).hint; expect(hint).toContain("subject"); expect(hint).toContain("200"); }
});
