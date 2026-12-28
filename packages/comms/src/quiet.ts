// Quiet hours in the owner's time zone, computed with Intl only (no tz library):
// DST shifts are handled by asking Intl for the wall clock at a given instant.

export interface QuietHours { enabled: boolean; start: string; end: string; tz: string }
export const DEFAULT_QUIET: QuietHours = { enabled: true, start: "23:00", end: "07:30", tz: "Europe/Brussels" };

const minutes = (hhmm: string) => { const [h, m] = hhmm.split(":").map(Number); return h! * 60 + m!; };

function wallClock(instant: number, tz: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23",
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })
    .formatToParts(instant).map(part => [part.type, Number(part.value)]));
  return { y: parts.year!, mo: parts.month!, d: parts.day!, h: parts.hour!, mi: parts.minute!, s: parts.second! };
}

/** UTC instant at which the wall clock in `tz` reads y-mo-d hh:mm (the later one if it is skipped by DST). */
export function zonedInstant(y: number, mo: number, d: number, hh: number, mm: number, tz: string) {
  const target = Date.UTC(y, mo - 1, d, hh, mm);
  let guess = target;
  const drift = (instant: number) => { const w = wallClock(instant, tz); return target - Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s); };
  for (let i = 0; i < 2; i++) guess += drift(guess);
  // A wall time skipped by spring-forward never matches; the iteration then lands
  // just before the gap, so step forward across it.
  const left = drift(guess);
  return left > 0 ? guess + left : guess;
}

export const isValidTimeZone = (tz: string) => { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; } };

/** If `now` falls inside quiet hours, the instant they end; otherwise null. Windows may cross midnight. */
export function quietUntil(now: number, quiet: QuietHours): number | null {
  if (!quiet.enabled) return null;
  const start = minutes(quiet.start), end = minutes(quiet.end);
  if (start === end) return null;
  const w = wallClock(now, quiet.tz);
  const current = w.h * 60 + w.mi;
  const inside = start < end ? current >= start && current < end : current >= start || current < end;
  if (!inside) return null;
  // The window ends today if we are before `end`, otherwise tomorrow (we are in the evening part).
  const day = new Date(Date.UTC(w.y, w.mo - 1, w.d + (current < end ? 0 : 1)));
  return zonedInstant(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), Math.floor(end / 60), end % 60, quiet.tz);
}

/** Push channels interrupt; email and log never wait. High urgency always goes through. */
export const PUSH_CHANNELS = new Set(["poke", "ntfy", "discord"]);
export function deferForQuiet(channel: string, urgency: string, now: number, quiet: QuietHours) {
  return PUSH_CHANNELS.has(channel) && urgency !== "high" ? quietUntil(now, quiet) : null;
}
