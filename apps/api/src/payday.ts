/**
 * Paydays on the company's own clock. An owner in Sydney who picks 1 May at 9 means May's pay, though in UTC it is
 * still 30 April. A payday saved before the zone was kept has none and counts in UTC, as it always did.
 */

/** Does this server know that zone? */
export function knownZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The zone a company's paydays count in. One this server doesn't know must not hold up everybody else's payday. */
export const zoneOf = (saved: string | null) => (saved && knownZone(saved) ? saved : "UTC");

/** What the clock in `zone` shows at that moment, written as if it were UTC so it can be counted with. */
function wallClock(at: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(at);
  const n = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
}

/** The date there at that moment: 2027-05-01. */
export const dateIn = (at: string, zone: string) => new Date(wallClock(Date.parse(at), zone)).toISOString().slice(0, 10);

const DAY_MS = 86_400_000;

/** The moment that clock shows `wall`. An hour the clocks skip moves on by an hour; one they repeat is its first time. */
function momentOf(wall: number, zone: string): number {
  // How far the zone is from UTC shortly before and shortly after that time.
  const offsets = [wall - DAY_MS, wall + DAY_MS].map((t) => wallClock(t, zone) - t);
  return wall - (offsets.find((o) => wallClock(wall - o, zone) === wall) ?? offsets[0]!);
}

/** The first payday after `after`: the same day each month and the same time on that clock, or the month's last day when it is shorter. */
export function nextPayday(from: string, day: number, after = Date.now(), zone = "UTC"): string {
  const d = new Date(wallClock(Date.parse(from), zone));
  for (let month = d.getUTCMonth() + 1; ; month++) {
    const last = new Date(Date.UTC(d.getUTCFullYear(), month + 1, 0)).getUTCDate();
    const at = momentOf(Date.UTC(d.getUTCFullYear(), month, Math.min(day, last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()), zone);
    if (at > after) return new Date(at).toISOString();
  }
}

export interface Period {
  /** The first moment that counts. */
  from: string;
  /** The first moment that doesn't: when the next one starts. */
  to: string;
}

/**
 * The week and the month of spending caps that `at` falls in, midnight to midnight on that clock. `weekStart` is a day of
 * the week, 0 for Sunday; `monthStart` a day every month has (1 to 28).
 */
export function capPeriods(at: string, { weekStart, monthStart, zone }: { weekStart: number; monthStart: number; zone: string }): { week: Period; month: Period } {
  const d = new Date(wallClock(Date.parse(at), zone));
  const [y, m, day] = [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()];
  const midnight = (month: number, dayOfMonth: number) => new Date(momentOf(Date.UTC(y, month, dayOfMonth), zone)).toISOString();
  const first = day - ((d.getUTCDay() - weekStart + 7) % 7);
  const started = day >= monthStart ? m : m - 1;
  return { week: { from: midnight(m, first), to: midnight(m, first + 7) }, month: { from: midnight(started, monthStart), to: midnight(started + 1, monthStart) } };
}
