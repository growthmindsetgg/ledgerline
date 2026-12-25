/**
 * The company's auditor key: it reads every confidential amount of the company, and Ledgerline has no copy.
 * It is kept in the owner's browser (lib/identity.ts). Here: keeping it while the company is being saved,
 * the text to save elsewhere, and putting a saved one back after checking it against the public key on Stellar.
 * The key itself never goes into an error, a log or a request.
 */
import { H, chainClient, pointToBytes, scalarMul, type Deployments, type WorkspaceContracts } from "@ledgerline/core";
import { loadAuditorSecret, saveAuditorSecret } from "./identity";

type Company = { id: string; contracts: WorkspaceContracts; deployments: Deployments };

/** Where the key waits until the company has an id: under its token's address, which is known first. */
const waitingKey = (pk: string, token: string) => `ledgerline:auditor-new:${pk}:${token}`;

function moveToCompany(pk: string, token: string, wsId: string): string | null {
  const hex = localStorage.getItem(waitingKey(pk, token));
  if (!hex) return null;
  saveAuditorSecret(pk, wsId, hex);
  localStorage.removeItem(waitingKey(pk, token));
  return hex;
}

/** Save the company with `post`. Its key is stored first, so an answer that gets lost doesn't take the key with it. */
export async function saveCompany<T extends { id: string }>(pk: string, token: string, secretHex: string, post: () => Promise<T>): Promise<T> {
  localStorage.setItem(waitingKey(pk, token), secretHex);
  const ws = await post();
  moveToCompany(pk, token, ws.id);
  return ws;
}

/** This person's key for the company, also when the answer that named the company never arrived. */
export const findAuditorKey = (pk: string, ws: { id: string; contracts: { token: string } }): string | null =>
  loadAuditorSecret(pk, ws.id) ?? moveToCompany(pk, ws.contracts.token, ws.id);

/** The key as it is copied: always 64 characters. */
export const auditorKeyText = (secretHex: string) => secretHex.padStart(64, "0");

/** The file Download saves. `readAuditorKey` finds the key in it, so the whole text can be pasted back. */
export const auditorKeyFile = (company: string, secretHex: string) =>
  [
    `Auditor key for ${company} (Ledgerline)`,
    "",
    auditorKeyText(secretHex),
    "",
    "This key can read the company's confidential amounts. Keep it private. Ledgerline can't recover it.",
    "To use it in another browser, sign in as the owner, open Settings and paste it.",
    "",
  ].join("\r\n");

/** The key in what someone pasted: the key itself, the saved file's text or an auditor's invite link. Null when there is none. */
export function readAuditorKey(text: string): string | null {
  const bare = /^(?:0x)?([0-9a-f]{32,64})$/i.exec(text.replace(/\s+/g, ""));
  const link = /#k=([0-9a-f]{32,64})(?![0-9a-f])/i.exec(text);
  const inFile = /(?<![0-9a-f])([0-9a-f]{64})(?![0-9a-f])/i.exec(text);
  const hex = (bare ?? link ?? inFile)?.[1];
  return hex ? auditorKeyText(hex.toLowerCase()) : null;
}

const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");
/** The public half, made as generateAuditorKey (packages/core) makes it. */
const publicHalf = (secretHex: string) => hexOf(pointToBytes(scalarMul(BigInt(`0x${secretHex}`), H)));
/** The public key registered on Stellar for this company. Asking for it sends only the auditor's number. */
const registeredKey = async (ws: Company) => pointToBytes(await chainClient(ws.deployments).auditorKey(ws.contracts.auditorId));

/** Store a pasted key, but only when it is this company's. Otherwise nothing is stored and the error says why. */
export async function restoreAuditorKey(pk: string, ws: Company, text: string, registered: (ws: Company) => Promise<Uint8Array> = registeredKey): Promise<void> {
  const hex = readAuditorKey(text);
  if (!hex) throw new Error("That isn't an auditor key. Paste the whole key you saved.");
  const expected = await registered(ws).catch(() => {
    throw new Error("Couldn't check the key with Stellar, so it wasn't saved. Try again in a minute.");
  });
  if (publicHalf(hex) !== hexOf(expected)) throw new Error("This key isn't the one for this company, so it wasn't saved. Check that you copied all of it.");
  saveAuditorSecret(pk, ws.id, hex);
}
