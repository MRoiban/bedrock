import { expect, test } from "bun:test";
import { DEFAULT_QUIET, deferForQuiet, quietUntil, zonedInstant } from "./quiet";

const brussels = (iso: string) => new Date(iso).getTime();
const quiet = DEFAULT_QUIET; // 23:00–07:30 Europe/Brussels

test("outside quiet hours nothing is deferred", () => {
  expect(quietUntil(brussels("2026-10-20T12:00:00+02:00"), quiet)).toBeNull();
  expect(quietUntil(brussels("2026-10-20T22:59:00+02:00"), quiet)).toBeNull();
  expect(quietUntil(brussels("2026-10-21T07:30:00+02:00"), quiet)).toBeNull();
});

test("the window crosses midnight in both halves", () => {
  const end = brussels("2026-10-21T07:30:00+02:00");
  expect(quietUntil(brussels("2026-10-20T23:00:00+02:00"), quiet)).toBe(end);
  expect(quietUntil(brussels("2026-10-21T00:15:00+02:00"), quiet)).toBe(end);
  expect(quietUntil(brussels("2026-10-21T07:29:00+02:00"), quiet)).toBe(end);
});

test("autumn DST: the night of 2026-10-25 ends at 07:30 CET (+01:00)", () => {
  expect(quietUntil(brussels("2026-10-24T23:30:00+02:00"), quiet)).toBe(brussels("2026-10-25T07:30:00+01:00"));
  // 02:30 happens twice that night; both readings are inside the window.
  expect(quietUntil(brussels("2026-10-25T02:30:00+02:00"), quiet)).toBe(brussels("2026-10-25T07:30:00+01:00"));
  expect(quietUntil(brussels("2026-10-25T02:30:00+01:00"), quiet)).toBe(brussels("2026-10-25T07:30:00+01:00"));
});

test("spring DST: the night of 2026-03-29 ends at 07:30 CEST (+02:00)", () => {
  expect(quietUntil(brussels("2026-03-28T23:30:00+01:00"), quiet)).toBe(brussels("2026-03-29T07:30:00+02:00"));
  expect(quietUntil(brussels("2026-03-29T01:59:00+01:00"), quiet)).toBe(brussels("2026-03-29T07:30:00+02:00"));
});

test("a window inside one day and a disabled window", () => {
  const day = { ...quiet, start: "12:00", end: "14:00" };
  expect(quietUntil(brussels("2026-10-20T13:00:00+02:00"), day)).toBe(brussels("2026-10-20T14:00:00+02:00"));
  expect(quietUntil(brussels("2026-10-20T14:00:00+02:00"), day)).toBeNull();
  expect(quietUntil(brussels("2026-10-21T00:15:00+02:00"), { ...quiet, enabled: false })).toBeNull();
});

test("high urgency and email bypass quiet hours", () => {
  const night = brussels("2026-10-21T00:15:00+02:00");
  expect(deferForQuiet("poke", "high", night, quiet)).toBeNull();
  expect(deferForQuiet("ntfy", "high", night, quiet)).toBeNull();
  expect(deferForQuiet("discord", "high", night, quiet)).toBeNull();
  expect(deferForQuiet("email", "low", night, quiet)).toBeNull();
  expect(deferForQuiet("poke", "normal", night, quiet)).toBe(brussels("2026-10-21T07:30:00+02:00"));
  expect(deferForQuiet("ntfy", "low", night, quiet)).toBe(brussels("2026-10-21T07:30:00+02:00"));
  expect(deferForQuiet("discord", "normal", night, quiet)).toBe(brussels("2026-10-21T07:30:00+02:00"));
  expect(deferForQuiet("discord", "low", night, quiet)).toBe(brussels("2026-10-21T07:30:00+02:00"));
});

test("zonedInstant resolves a skipped spring-forward time to a real instant", () => {
  expect(zonedInstant(2026, 3, 29, 2, 30, "Europe/Brussels")).toBe(brussels("2026-03-29T03:30:00+02:00"));
});
