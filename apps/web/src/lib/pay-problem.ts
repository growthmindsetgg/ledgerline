/**
 * Why an approved claim isn't paid yet, said to the person reading it. Only the owner can set money aside, and the
 * server pays the claim by itself once they have, so nobody else is sent to Treasury or told how much is left.
 * `message` is the text the server stored; null means it is some other failure, whose own words can be shown.
 * `byHand`: a claim the server never pays by itself (`by_hand` in GET /expenses), so nobody is told that it will.
 */
import type { Role } from "./session";

export function claimPayProblem(message: string, { role, mine, byHand }: { role: Role; mine: boolean; byHand?: boolean }): string | null {
  // All the server tells an employee about their own claim; it stays as it is.
  if (message === "The owner will pay it.") return null;
  // The owner's wording comes first, also on their own claim.
  const owner = role === "owner";
  const next = (byItself: string, paidByHand: string) => (byHand ? paidByHand : byItself);
  if (/operator not ready/i.test(message)) {
    return owner && /not ready \(failed/i.test(message)
      ? `Setting up your company didn't finish. Try again from Overview, ${next("and this is paid by itself after that", "then pay this on Expenses")}.`
      : `Your company is still being set up. ${next("This is paid by itself after that.", `${owner ? "You" : "The owner"} can pay this after that.`)}`;
  }
  // As it was stored before the amount was left out.
  const left = /operator's allowance has ([\d,.]+) left/i.exec(message)?.[1];
  const none = /operator has no allowance/i.test(message);
  const expired = /operator's allowance has expired/i.test(message);
  const short = !!left || /operator's allowance (doesn't cover|is too small)/i.test(message);
  // The claimant can't do anything about any other failure; whoever can pay it reads what went wrong.
  if (!none && !expired && !short) return owner || !mine ? null : "The payment didn't go through. The owner can pay it again.";
  if (!owner && mine) return `Waiting for your company to set money aside. ${next("It's paid by itself after that.", "The owner can pay it after that.")}`;
  const what = none
    ? "No money is set aside for automatic payments."
    : expired
      ? "The money set aside for automatic payments has run past its end date."
      : owner && left
        ? `Only ${left} tUSDC is set aside for automatic payments.`
        : "The money set aside for automatic payments doesn't cover this one.";
  return owner
    ? `${what} Set ${short ? "more" : "some"} aside on Treasury${next(" and it's paid by itself", ", then pay it on Expenses")}.`
    : `${what} The owner can set money aside${next(", and it's then paid by itself", ". Then you can pay it here")}.`;
}
