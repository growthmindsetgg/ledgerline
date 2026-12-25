/**
 * Why an approved claim isn't paid yet, said to the person reading it. Only the owner can set money aside, and the
 * server pays the claim by itself once they have, so nobody else is sent to Treasury or told how much is left.
 * `message` is the text the server stored; null means it is some other failure, whose own words can be shown.
 */
import type { Role } from "./session";

export function claimPayProblem(message: string, { role, mine }: { role: Role; mine: boolean }): string | null {
  // The owner's wording comes first, also on their own claim.
  const owner = role === "owner";
  if (/operator not ready/i.test(message)) {
    return owner && /not ready \(failed/i.test(message)
      ? "Setting up your company didn't finish. Try again from Overview, and this is paid by itself after that."
      : "Your company is still being set up. This is paid by itself after that.";
  }
  if (/^trying again \(/.test(message)) return "The payment didn't go through this time. It's tried again by itself.";
  // The owner's browser knows the company's balance, so the server keeps only this of what it said.
  if (/^the owner's payment didn't go through/.test(message))
    return owner ? "Your payment didn't go through. You can pay it again." : "The owner's payment didn't go through. They can pay it again.";
  // As it was stored before the amount was left out.
  const left = /operator's allowance has ([\d,.]+) left/i.exec(message)?.[1];
  const none = /operator has no allowance/i.test(message);
  const expired = /operator's allowance has expired/i.test(message);
  const short = !!left || /operator's allowance doesn't cover/i.test(message);
  // The claimant can't do anything about any other failure; whoever can pay it reads what went wrong.
  if (!none && !expired && !short) return owner || !mine ? null : "The payment didn't go through. The owner can pay it again.";
  if (!owner && mine) return "Waiting for your company to set money aside. It's paid by itself after that.";
  const what = none
    ? "No money is set aside for automatic payments."
    : expired
      ? "The money set aside for automatic payments has run past its end date."
      : owner && left
        ? `Only ${left} tUSDC is set aside for automatic payments.`
        : "The money set aside for automatic payments doesn't cover this one.";
  return owner
    ? `${what} Set ${short ? "more" : "some"} aside on Treasury and it's paid by itself.`
    : `${what} The owner can set money aside, and it's then paid by itself.`;
}
