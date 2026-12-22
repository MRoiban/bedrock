import { expect, test } from "bun:test";
import { prepareInbound } from "./inbound";

const id = "01K7YYFEP30000000000000000", older = "01K7YYFEP20000000000000000";
const env = { COMMS_MAIL_DOMAIN: "notify.example.test" };
const input = (inReplyTo: string | null, references: string | null = null) => ({
  from: "owner@example.test", to: "calendar@notify.example.test", subject: "Re: Hello", text: "Hi",
  headers: { "message-id": null, "in-reply-to": inReplyTo, references }, raw_base64: "SGk=",
});

test("inbound header IDs accept bare ULIDs and relay IDs on the configured domain", () => {
  expect(prepareInbound(input(`<${id.toLowerCase()}@NOTIFY.EXAMPLE.TEST>`), env).references).toEqual([id]);
  expect(prepareInbound(input(`<${id}>`), env).references).toEqual([id]);
  expect(prepareInbound(input(id), env).references).toEqual([id]);
  expect(prepareInbound(input(`<${id}@mail.example.test>`), { COMMS_MAIL_DOMAIN: "MAIL.example.test" }).references).toEqual([id]);
  expect(prepareInbound(input(`<${id}@notify.example.test>`), { COMMS_MAIL_DOMAIN: "mail.example.test" }).references).toEqual([]);
});

test("threading ignores foreign domains and malformed IDs, keeping parent precedence and deduplicating", () => {
  const prepared = prepareInbound(input(`<${id}@notify.example.test> <${id}@evil.test> <nope@notify.example.test>`,
    `<${older}@NOTIFY.EXAMPLE.TEST> <${id}> <${older}@evil.test> <${id}@notify.example.test@evil.test>`), env);
  expect(prepared.references).toEqual([id, older]);
  expect(prepareInbound(input(null, `<${older}@notify.example.test> <${id}@notify.example.test>`), env).references).toEqual([id, older]);
});
