/**
 * Owner treasury payments that were sent but are not recorded yet, per claim. The list is kept in the browser and
 * shared by every open tab, so each change is made to the list as it is stored now, never to an older copy: a tab
 * that wrote its own copy back would drop a payment made in another one, and the claim could be paid twice.
 * No page code, so it can be tested.
 */

/** `confirmed`: the wallet saw the payment succeed; otherwise it timed out unconfirmed. */
export type Unrecorded = { tx: string; confirmed: boolean };
export type UnrecordedList = Record<string, Unrecorded>;

/** The stored list; empty when there is none or it can't be read. */
export function parseUnrecorded(raw: string | null): UnrecordedList {
  try {
    const list = JSON.parse(raw ?? "{}") as UnrecordedList | null;
    return list && typeof list === "object" ? list : {};
  } catch {
    return {};
  }
}

/** The list after one change. What this tab holds stays in it, in case the browser refused to store it earlier. */
export function changeUnrecorded(held: UnrecordedList, raw: string | null, id: string, u: Unrecorded | null): UnrecordedList {
  const next = { ...held, ...parseUnrecorded(raw) };
  if (u) next[id] = u;
  else delete next[id];
  return next;
}

/** What this tab holds after the stored list changed elsewhere: only what was taken off there goes here too. */
export function followUnrecorded(held: UnrecordedList, before: string | null, after: string | null): UnrecordedList {
  const now = parseUnrecorded(after);
  const next = { ...held, ...now };
  for (const id of Object.keys(parseUnrecorded(before))) if (!now[id]) delete next[id];
  return next;
}
