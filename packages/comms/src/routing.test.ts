import { expect, test } from "bun:test";
import { planRoutes } from "./routing";
import type { Client, Destination, DestinationLink, LinkChannel } from "./schema";
import { DEFAULT_ROUTING } from "./settings";

const client: Client = { id: "c", name: "chrono", displayName: "Chrono", tokenId: "t", senderLocalPart: "chrono", allowExternalRecipients: false,
  allowedChannels: ["email", "poke", "ntfy"], ratePerHour: 60, ratePerDay: 500, createdAt: 0, revokedAt: null };
const me: Destination = { id: "me", label: "Me", email: "me@example.test", emailVerifiedInCf: true, poke: true, ntfy: true, createdAt: 0 };
const env = { CF_ACCOUNT_ID: "a", CF_EMAIL_TOKEN: "t", POKE_API_KEY: "p", NTFY_TOPIC: "topic" };
const plan = (over: Partial<Parameters<typeof planRoutes>[0]> = {}) => planRoutes({ to: ["me"], channels: null, urgency: "normal", client,
  destinations: new Map([["me", me]]), links: new Map(), policy: DEFAULT_ROUTING, env, now: 1, ...over });
const pairs = (result: ReturnType<typeof planRoutes>) => result.deliveries.map(d => `${d.channel}:${d.target}`);

test("urgency picks channels from the policy", () => {
  expect(pairs(plan())).toEqual(["poke:poke"]);
  expect(pairs(plan({ urgency: "high" }))).toEqual(["ntfy:ntfy", "poke:poke"]);
  expect(pairs(plan({ urgency: "high", destinations: new Map([["me", { ...me, ntfy: false }]]) }))).toEqual(["poke:poke"]);
  expect(pairs(plan({ urgency: "low" }))).toEqual(["email:me@example.test"]);
});

test("explicit channels intersect with client and destination support", () => {
  expect(pairs(plan({ channels: ["email", "ntfy"] }))).toEqual(["email:me@example.test", "ntfy:ntfy"]);
  expect(() => plan({ channels: ["ntfy"], destinations: new Map([["me", { ...me, ntfy: false }]]) })).toThrow(expect.objectContaining({ code: "NO_ROUTE" }));
  expect(() => plan({ channels: ["poke"], client: { ...client, allowedChannels: ["email"] } })).toThrow(expect.objectContaining({ code: "NO_ROUTE" }));
});

test("an active Discord link routes to its external id with client permission", () => {
  const linked = { client: { ...client, allowedChannels: [...client.allowedChannels, "discord" as const] },
    links: new Map<string, Map<LinkChannel, string>>([["me", new Map([["discord", "user-123"]])]]) };
  expect(pairs(plan({ ...linked, channels: ["discord"] }))).toEqual(["discord:user-123"]);
  expect(() => plan({ ...linked, client, channels: ["discord"] })).toThrow(expect.objectContaining({ code: "NO_ROUTE" }));
  try { plan({ ...linked, channels: ["poke"], destinations: new Map([["me", { ...me, poke: false }]]) }); }
  catch (error) { expect(error).toMatchObject({ code: "NO_ROUTE", hint: expect.stringContaining("discord") }); }
});

test("disconnected links are omitted from routing input and cannot supply a Discord route", () => {
  const rows: DestinationLink[] = [{ destinationId: "me", channel: "discord", externalId: "user-123", externalName: "Person",
    status: "disconnected", linkedAt: 0, updatedAt: 1, lastError: null }];
  const links = new Map<string, Map<LinkChannel, string>>(rows.filter(row => row.status === "active")
    .map(row => [row.destinationId, new Map([[row.channel, row.externalId]])]));
  expect(() => plan({ links, client: { ...client, allowedChannels: ["discord"] }, channels: ["discord"] }))
    .toThrow(expect.objectContaining({ code: "NO_ROUTE", hint: expect.stringContaining("log") }));
});

test("log is always allowed and targets the destination id", () => {
  expect(pairs(plan({ channels: ["log"], client: { ...client, allowedChannels: ["email"] } }))).toEqual(["log:me"]);
});

test("raw addresses need the external opt-in and only go by email", () => {
  expect(() => plan({ to: ["x@example.test"], channels: ["email"] })).toThrow(expect.objectContaining({ code: "RECIPIENT_NOT_ALLOWED", status: 403 }));
  const open = { ...client, allowExternalRecipients: true };
  const result = plan({ to: ["x@example.test", "me"], channels: ["email"], client: open });
  expect(pairs(result)).toEqual(["email:x@example.test", "email:me@example.test"]);
  expect(result.allEmailVerified).toBe(false);
  expect(() => plan({ to: ["x@example.test"], channels: ["poke"], client: open })).toThrow(expect.objectContaining({ code: "NO_ROUTE" }));
  expect(() => plan({ to: ["nobody"] })).toThrow(expect.objectContaining({ code: "UNKNOWN_DESTINATION" }));
});

test("same channel and target across recipients is delivered once", () => {
  const you = { ...me, id: "you", email: "you@example.test" };
  expect(pairs(plan({ to: ["me", "you"], destinations: new Map([["me", me], ["you", you]]) }))).toEqual(["poke:poke"]);
});

test("unconfigured channels fail with a hint in production and print in dev", () => {
  const failed = plan({ env: {} }).deliveries[0]!;
  expect(failed.error).toMatchObject({ code: "CHANNEL_UNCONFIGURED", hint: expect.stringContaining("POKE_API_KEY") });
  expect(pairs(plan({ env: { BEDROCK_DEV: "1" } }))).toEqual(["log:poke:poke"]);
});
