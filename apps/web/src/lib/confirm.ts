/**
 * Actions the server wants signed by the person themselves (apps/api/src/confirm.ts): it answers 428 with a text that
 * says what is about to happen, and the same request goes again with the signature.
 */

/** How every text this app signs for its server begins: signing in, and confirming one action. */
const OURS = ["Sign in to Ledgerline\n", "Confirm in Ledgerline\n"];

/**
 * A private balance opens with a signature too. So nothing the server sends is signed unless it is plainly one of the
 * two texts above: otherwise a server somebody else had taken over could ask for that signature instead.
 */
export function assertOurs(message: string): string {
  if (!OURS.some((start) => message.startsWith(start))) throw new Error("The server asked for a signature this app doesn't know, so nothing was signed.");
  return message;
}

/** The headers that answer a 428, or null when this answer asks for nothing. */
export async function confirmation(status: number, answer: unknown, sign: (message: string) => Promise<string>): Promise<Record<string, string> | null> {
  const ask = status === 428 ? (answer as { confirm?: { nonce?: unknown; message?: unknown } } | null)?.confirm : undefined;
  if (typeof ask?.nonce !== "string" || typeof ask.message !== "string") return null;
  return { "x-confirm-nonce": ask.nonce, "x-confirm-signature": await sign(ask.message) };
}
