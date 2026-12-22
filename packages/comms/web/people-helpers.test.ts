import { describe, expect, test } from "bun:test";
import { DAY_MS, discordStatus, inviteShareText, pendingInvites, relativeExpiry, shareMode, type InviteView, type PersonLink } from "./people-helpers";

const now = 1_800_000_000_000;
const invite = (changes: Partial<InviteView> = {}): InviteView => ({ id: "invite", destinationId: "alex", channels: ["discord"], createdAt: now,
  expiresAt: now + 7 * DAY_MS, revokedAt: null, used: {}, state: "active", ...changes });
const link = (changes: Partial<PersonLink> = {}): PersonLink => ({ channel: "discord", externalId: "123", externalName: "alex",
  status: "active", linkedAt: now, updatedAt: now, lastError: null, ...changes });

describe("relative invite expiry", () => {
  test("uses a human unit and handles boundaries", () => {
    expect(relativeExpiry(now + 7 * DAY_MS, now)).toBe("expires in 7 days");
    expect(relativeExpiry(now + 6 * DAY_MS - 1000, now)).toBe("expires in 6 days");
    expect(relativeExpiry(now + DAY_MS, now)).toBe("expires in 1 day");
    expect(relativeExpiry(now + 3_600_000, now)).toBe("expires in 1 hour");
    expect(relativeExpiry(now + 120_000, now)).toBe("expires in 2 minutes");
    expect(relativeExpiry(now + 60_000, now)).toBe("expires in 1 minute");
    expect(relativeExpiry(now + 1, now)).toBe("expires in less than a minute");
    expect(relativeExpiry(now, now)).toBe("expired");
    expect(relativeExpiry(now - DAY_MS, now)).toBe("expired");
  });
});
describe("Discord person status", () => {
  test("a connected link takes precedence over invites", () => {
    expect(discordStatus("alex", [link()], [invite()], now)).toEqual({ kind: "connected", text: "Discord connected ✓ · alex" });
    expect(discordStatus("alex", [link({ externalName: null })], [], now).text).toBe("Discord connected ✓");
  });
  test("disconnection takes precedence and explains removed-app errors", () => {
    for (const code of ["DISCORD_50278", "DISCORD_50007", "DISCORD_10013", "50007"]) {
      expect(discordStatus("alex", [link({ status: "disconnected", lastError: { code, message: "Forbidden" } })], [invite()], now))
        .toEqual({ kind: "disconnected", text: "Disconnected: they removed the app" });
    }
    expect(discordStatus("alex", [link({ status: "disconnected", lastError: null })], [], now).text).toBe("Disconnected: they removed the app");
    expect(discordStatus("alex", [link({ status: "disconnected", lastError: { code: "OTHER", message: "Account suspended" } })], [], now).text)
      .toBe("Disconnected: Account suspended");
  });
  test("only an unexpired, unused, unrevoked Discord invite for this person is pending", () => {
    expect(discordStatus("alex", [], [invite()], now)).toEqual({ kind: "pending", text: "Invite pending · expires in 7 days" });
    for (const item of [invite({ destinationId: "someone-else" }), invite({ expiresAt: now }), invite({ channels: [] }),
      invite({ used: { discord: 0 } }), invite({ revokedAt: now }), invite({ state: "used" }), invite({ state: "expired" }), invite({ state: "revoked" })]) {
      expect(discordStatus("alex", [], [item], now)).toEqual({ kind: "none", text: "Not connected" });
    }
    expect(discordStatus("alex", [], [], now).text).toBe("Not connected");
  });
  test("newest eligible invite supplies the status, independent of response order", () => {
    const older = invite({ createdAt: now - 1000, expiresAt: now + DAY_MS });
    expect(pendingInvites([older, invite()], "alex", now)[0]?.expiresAt).toBe(now + 7 * DAY_MS);
    expect(discordStatus("alex", [], [older, invite()], now).text).toContain("7 days");
  });
});
describe("share availability", () => {
  test("offers native share only when callable, otherwise Copy", () => {
    expect(shareMode(undefined)).toBe("copy");
    expect(shareMode({})).toBe("copy");
    expect(shareMode({ share: null })).toBe("copy");
    expect(shareMode({ share: true })).toBe("copy");
    expect(shareMode({ share() {} })).toBe("share");
  });
  test("includes an optional owner name without an empty prefix", () => {
    expect(inviteShareText("  Sam  ")).toBe("Sam invited you. Tap to get notifications on Discord");
    for (const name of [null, undefined, "", "  "]) expect(inviteShareText(name)).toBe("You're invited. Tap to get notifications on Discord");
  });
});
