import { BedrockError } from "../error";

export function parseCron(expression: string) {
  const invalid = () => { throw new BedrockError("INVALID_CRON", `Invalid cron: ${expression}`, "Use five numeric fields: minute hour day month weekday; *, lists, ranges and /steps are supported."); };
  if (typeof expression !== "string") invalid();
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) invalid();
  const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;
  const sets = fields.map((field, index) => {
    const [min, max] = bounds[index]!;
    const values = new Set<number>();
    for (const part of field.split(",")) {
      const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
      if (!match) invalid();
      const base = match![1]!;
      const step = Number(match![2] ?? 1);
      const range = base.split("-").map(Number);
      const start = base === "*" ? min : range[0]!;
      const end = base === "*" ? max : range[1] ?? (match![2] ? max : start);
      if (!Number.isInteger(step) || step < 1 || start < min || end > max || start > end) invalid();
      for (let value = start; value <= end; value += step) values.add(index === 4 && value === 7 ? 0 : value);
    }
    return values;
  });
  const matchesDay = (date: Date) => {
    const values = [date.getMinutes(), date.getHours(), date.getDate(), date.getMonth() + 1, date.getDay()];
    const day = sets[2]!.has(values[2]!);
    const weekday = sets[4]!.has(values[4]!);
    // Traditional cron uses OR when both day selectors are restricted.
    const days = fields[2]!.startsWith("*") || fields[4]!.startsWith("*") ? day && weekday : day || weekday;
    return days && sets[3]!.has(values[3]!);
  };
  return Object.assign((date: Date) => matchesDay(date) && sets[0]!.has(date.getMinutes()) && sets[1]!.has(date.getHours()), { matchesDay });
}

/** The first matching minute after `after`, or MAX_SAFE_INTEGER for a date that never comes. */
export function nextRun(cron: string, after: number) {
  const matches = parseCron(cron);
  let time = (Math.floor(after / 60000) + 1) * 60000;
  // Leap days can be eight years apart around a non-leap century.
  const end = time + 9 * 366 * 86400000;
  while (time < end) {
    const date = new Date(time);
    if (matches(date)) return time;
    if (!matches.matchesDay(date)) time = date.setHours(24, 0, 0, 0);
    else time += 60000;
  }
  return Number.MAX_SAFE_INTEGER;
}
