import { expect, test } from "bun:test";
import { availableSlug, hashCode, inviteView, randomCode, slugLabel, validCode, validInvite } from "./invites";
import type { FunctionContext } from "bedrock";
import type { Invite } from "./schema";

const fixture = (changes: Partial<Invite> = {}): Invite => ({ id: "invite", codeHash: "hash", destinationId: "person", channels: ["discord"],
  used: {}, createdAt: 1, expiresAt: 100, revokedAt: null, ...changes });
test("invite codes have 256 random bits and are stored as SHA-256 hex only", () => {
  const codes = Array.from({ length: 40 }, randomCode);
  expect(new Set(codes).size).toBe(40);
  expect(codes.every(code => code.length === 43 && validCode(code))).toBe(true);
  expect(hashCode("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  for (const bad of ["", "a".repeat(42), "a".repeat(44), "/".repeat(43), "a".repeat(43) + "\n"]) expect(validCode(bad)).toBe(false);
  expect(inviteView(fixture())).not.toHaveProperty("codeHash");
});
test("channel validity is strict at expiry and when used or revoked; view precedence is stable", () => {
  expect(validInvite(fixture(), "discord", 99)).toBe(true);
  for (const row of [undefined, fixture({ expiresAt: 99 }), fixture({ revokedAt: 0 }), fixture({ used: { discord: 0 } }), fixture({ channels: [] })])
    expect(validInvite(row, "discord", 99)).toBe(false);
  expect(inviteView(fixture({ revokedAt: 0, used: { discord: 2 } }), 200).state).toBe("revoked");
  expect(inviteView(fixture({ used: { discord: 2 } }), 200).state).toBe("used");
  expect(inviteView(fixture(), 100).state).toBe("expired");
  expect(inviteView(fixture(), 99).state).toBe("active");
});
test("slugging strips accents, bounds length, and chooses suffixes without exceeding 32 characters", () => {
  expect(slugLabel("  Éléonore & André !!")).toBe("eleonore-andre");
  expect(slugLabel("你好 ❤️")).toBe("person");
  expect(slugLabel("a".repeat(31) + " x")).toBe("a".repeat(31));
  let lookups = 0;
  const db = { select: () => ({ from: () => ({ where: () => ({ get: () => ++lookups <= 2 ? { id: "taken" } : undefined }) }) }) } as unknown as FunctionContext["db"];
  expect(availableSlug(db, "A".repeat(64))).toBe("a".repeat(30) + "-3");
});
