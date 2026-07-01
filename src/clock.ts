// Injectable clock — the ONE seam for every schedule, cutoff, expiry, and
// "today" decision in the bot, so time-based behavior is testable.
// Default: real Date. Tests override via setNow() / resetNow().

let testNow: Date | null = null;

/** Returns the current moment. Override with setNow() in tests. */
export function now(): Date {
  return testNow ?? new Date();
}

/** Set a fixed "current" time for testing. Pass null to reset to real time. */
export function setNow(fake: Date | null): void {
  testNow = fake;
}

/** Shortcut: return today's date as "YYYY-MM-DD" in the venue's timezone
 *  (default UTC for simplicity — the venue config can override). */
export function todayDate(tz?: string): string {
  const d = now();
  const opts: Intl.DateTimeFormatOptions = {
    timeZone: tz ?? "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  };
  const parts = new Intl.DateTimeFormat("en-CA", opts).formatToParts(d);
  const y = parts.find((p) => p.type === "year")!.value;
  const m = parts.find((p) => p.type === "month")!.value;
  const day = parts.find((p) => p.type === "day")!.value;
  return `${y}-${m}-${day}`;
}

/** Add N days to now and return as "YYYY-MM-DD". */
export function addDays(n: number, tz?: string): string {
  const d = new Date(now().getTime() + n * 86400000);
  const opts: Intl.DateTimeFormatOptions = {
    timeZone: tz ?? "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  };
  const parts = new Intl.DateTimeFormat("en-CA", opts).formatToParts(d);
  const y = parts.find((p) => p.type === "year")!.value;
  const m = parts.find((p) => p.type === "month")!.value;
  const day = parts.find((p) => p.type === "day")!.value;
  return `${y}-${m}-${day}`;
}
