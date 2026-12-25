/** Months as the API writes them ("2026-12"), on the reader's own clock: in India the 1st starts hours before it does in UTC. */

const ym = (year: number, month: number) => `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;

export const monthOf = (d: Date) => ym(d.getFullYear(), d.getMonth() + 1);

export function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const months = y * 12 + (m - 1) + by;
  return ym(Math.floor(months / 12), (months % 12) + 1);
}

/** The time zone of this browser, for example "Asia/Kolkata". */
export const ownZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
