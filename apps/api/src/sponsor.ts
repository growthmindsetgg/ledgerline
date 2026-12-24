/**
 * The company's fee account: a server-held key per workspace that holds only XLM and pays the network fees (and account
 * reserves) of its managers and employees, so none of them needs XLM. It is separate from the workspace agent on
 * purpose: emptying it can't stop the allowlist or the audit anchors, and it holds no role on any contract.
 *
 * It signs two things: a fee bump around a transaction the member already signed, and a setup that opens the member's
 * own account and trustlines. What it covers is decided on the transaction itself (@ledgerline/core sponsor.ts).
 */
import { HTTPException } from "hono/http-exception";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import {
  SPONSOR_MAX_FEE,
  TESTNET,
  buildSponsoredSetup,
  friendbotFund,
  setupNeeds,
  spareXlm,
  sponsorRefusal,
  wrapInFeeBump,
  type Deployments,
  type SetupNeeds,
  type SipDeployment,
} from "@ledgerline/core";
import { chainContext, withLock } from "./chain.ts";
import { decrypt, encrypt } from "./crypto.ts";
import { now, type DB } from "./db.ts";
import { limitKey, takeSlot } from "./ratelimit.ts";
import { sealedAccount } from "./sealed-service.ts";
import { sipDeploymentFor } from "./sip.ts";
import { membersWithRole, notify } from "./util.ts";
import type { WorkspaceRow } from "./workspace-service.ts";

const XLM = 10_000_000;
const DAY_MS = 86_400_000;
/**
 * Counted in the most each transaction offers, in stroops, not what it ends up costing (usually much less), so real
 * spending is always under these. A person's covers about 40 private actions a day.
 */
export const PERSON_DAILY = { scope: "sponsor.person", limit: 20 * XLM, windowMs: DAY_MS };
export const COMPANY_DAILY = { scope: "sponsor.company", limit: 500 * XLM, windowMs: DAY_MS };
/** Below this the owner is told, once a day. */
export const LOW_XLM = 50n * BigInt(XLM);
/** Opening an account with three trustlines locks 2.5 XLM and offers up to 0.06 in fees. */
const SETUP_SPARE = 5n * BigInt(XLM);

/**
 * Two setups built on the same sequence number can't both land. So the next one waits this long for the last to land;
 * someone slower than that to sign may be passed over, and then their wallet asks again (core sponsoredHold).
 */
const TURN_MS = 10_000;

export interface Covered {
  contracts: Set<string>;
  assets: Set<string>;
}

/** What the company pays for: its own token and sealed claims, tUSDC, and the investing contracts the app offers. */
export function coveredBy(ws: Pick<WorkspaceRow, "token_contract">, d: Pick<Deployments, "underlying">, sealed: string | null, sip: SipDeployment | null): Covered {
  const contracts = [ws.token_contract, d.underlying.contractId, sealed, sip?.sip, sip?.venue.router, sip?.lend?.contractId];
  return {
    contracts: new Set(contracts.filter((c): c is string => !!c)),
    assets: new Set([d.underlying.asset, ...(sip?.assets ?? []).map((a) => `${a.code}:${a.issuer}`)]),
  };
}

interface SponsorChain {
  spare(address: string): Promise<{ spare: bigint; sequence: string } | null>;
  needs(address: string, assets: string[]): Promise<SetupNeeds>;
  fund(address: string): Promise<void>;
  covered(db: DB, ws: WorkspaceRow): Promise<Covered>;
}

const realChain: SponsorChain = {
  spare: (a) => spareXlm(a, TESTNET),
  needs: (a, assets) => setupNeeds(a, assets, TESTNET),
  fund: (a) => friendbotFund(a, TESTNET),
  async covered(db, ws) {
    const { d } = await chainContext();
    return coveredBy(ws, d, sealedAccount(db, ws.id)?.contract ?? null, sipDeploymentFor(d.underlying.contractId));
  },
};
let chain = realChain;
/** Test seam: answer the chain questions from a stub (or go back to the chain with null). */
export function setSponsorChain(c: SponsorChain | null): void {
  chain = c ?? realChain;
}

const keyOf = (db: DB, wsId: string): Keypair | null => {
  const row = db.prepare("SELECT secret_enc FROM fee_sponsors WHERE workspace_id = ?").get(wsId) as { secret_enc: string } | undefined;
  return row ? Keypair.fromSecret(decrypt(row.secret_enc)) : null;
};

/** The company's fee account, made and funded the first time it is needed (companies from before this have none). */
export async function ensureSponsor(db: DB, wsId: string): Promise<{ key: Keypair; spare: bigint; sequence: string }> {
  if (!keyOf(db, wsId)) {
    // Two requests at once: the first insert wins and both read that key back.
    db.prepare("INSERT INTO fee_sponsors (workspace_id, secret_enc, created_at) VALUES (?, ?, ?) ON CONFLICT (workspace_id) DO NOTHING").run(wsId, encrypt(Keypair.random().secret()), now());
  }
  const key = keyOf(db, wsId)!;
  let acct = await chain.spare(key.publicKey());
  if (!acct) {
    acct = await withLock(key.publicKey(), async () => {
      await chain.fund(key.publicKey());
      for (let i = 0; ; i++) {
        const a = await chain.spare(key.publicKey());
        if (a || i >= 10) return a;
        await new Promise((r) => setTimeout(r, 1000));
      }
    });
  }
  if (!acct) throw new HTTPException(503, { message: "your company's fee account isn't ready yet; try again in a minute" });
  return { key, ...acct };
}

/** What the owner sees: null until the account has been made. */
export async function sponsorStatus(db: DB, wsId: string) {
  const key = keyOf(db, wsId);
  if (!key) return null;
  const spare = (await chain.spare(key.publicKey()))?.spare ?? 0n;
  return { address: key.publicKey(), spare: spare.toString(), low: spare < LOW_XLM };
}

/** Tell the owner the fee account is running out, at most once a day. */
function warnIfLow(db: DB, wsId: string, spare: bigint): void {
  if (spare >= LOW_XLM || !takeSlot(db, { scope: "sponsor.low", limit: 1, windowMs: DAY_MS }, wsId).ok) return;
  notify(db, wsId, membersWithRole(db, wsId, "owner"), "sponsor", "The account that pays your team's network fees is running low on XLM", "/treasury");
}

const outOfXlm = () => new HTTPException(503, { message: "your company's fee account is out of XLM; ask the owner to top it up" });

/** Pay the network fee of a transaction `member` signed, if it is one the company covers. */
export async function cover(db: DB, ws: WorkspaceRow, member: { userId: string; address: string }, xdr: string): Promise<string> {
  let tx;
  try {
    tx = TransactionBuilder.fromXDR(xdr, TESTNET.passphrase);
  } catch {
    throw new HTTPException(400, { message: "that isn't a Stellar transaction" });
  }
  const refusal = sponsorRefusal(tx, { address: member.address, ...(await chain.covered(db, ws)), now: Math.floor(Date.now() / 1000) });
  if (refusal || "innerTransaction" in tx) throw new HTTPException(403, { message: refusal ?? "not covered" });
  const { key, spare } = await ensureSponsor(db, ws.id);
  let bump;
  try {
    bump = wrapInFeeBump(tx, key.publicKey(), TESTNET);
  } catch {
    throw new HTTPException(403, { message: `its fee is above the ${SPONSOR_MAX_FEE / BigInt(XLM)} XLM limit` });
  }
  warnIfLow(db, ws.id, spare);
  if (spare < BigInt(bump.fee)) throw outOfXlm();
  // The person's own limit first, so someone over theirs takes nothing more from everyone's.
  if (!takeSlot(db, PERSON_DAILY, limitKey("user", `${ws.id}:${member.userId}`), Date.now(), Number(bump.fee)).ok) {
    throw new HTTPException(429, { message: "you've reached today's limit for covered fees; it starts again at midnight UTC" });
  }
  if (!takeSlot(db, COMPANY_DAILY, ws.id, Date.now(), Number(bump.fee)).ok) {
    throw new HTTPException(429, { message: "your company has reached today's limit for covered fees; it starts again at midnight UTC" });
  }
  bump.sign(key);
  return bump.toXDR();
}

/** A setup transaction for `address`, signed by the fee account and waiting for the member. null: nothing left to do. */
export async function setup(db: DB, ws: WorkspaceRow, address: string, assets: string[]): Promise<string | null> {
  const covered = await chain.covered(db, ws);
  if (assets.some((a) => !covered.assets.has(a))) throw new HTTPException(403, { message: "that asset isn't one your company covers" });
  const needs = await chain.needs(address, [...new Set(assets)]);
  if (!needs.account && !needs.assets.length) return null;
  const { key, spare } = await ensureSponsor(db, ws.id);
  warnIfLow(db, ws.id, spare);
  if (spare < SETUP_SPARE) throw outOfXlm();
  return withLock(key.publicKey(), async () => {
    const tx = buildSponsoredSetup(key.publicKey(), await takeTurn(db, ws.id, key.publicKey(), address), address, needs, TESTNET);
    tx.sign(key);
    return tx.toXDR();
  });
}

/** The fee account's sequence number for `address` to build on, once whoever had it before has used it or had their time. */
async function takeTurn(db: DB, wsId: string, sponsor: string, address: string): Promise<string> {
  for (;;) {
    const sequence = (await chain.spare(sponsor))?.sequence;
    if (!sequence) throw new HTTPException(503, { message: "your company's fee account isn't ready yet; try again in a minute" });
    const last = db.prepare("SELECT turn_sequence, turn_address, turn_at FROM fee_sponsors WHERE workspace_id = ?").get(wsId) as {
      turn_sequence: string | null;
      turn_address: string | null;
      turn_at: number | null;
    };
    const taken = last.turn_sequence === sequence && last.turn_address !== address && Date.now() - (last.turn_at ?? 0) < TURN_MS;
    if (!taken) {
      db.prepare("UPDATE fee_sponsors SET turn_sequence = ?, turn_address = ?, turn_at = ? WHERE workspace_id = ?").run(sequence, address, Date.now(), wsId);
      return sequence;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}
