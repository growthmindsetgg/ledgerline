/** Shapes of GET /api/sip/config, and small helpers the Invest sheets share. */
import type { ReactNode } from "react";
import { Asset, Operation } from "@stellar/stellar-sdk";
import { investReason, submitOperations, type LendAccount, type LendPool, type PositionSummary } from "@ledgerline/core";
import type { useSession } from "../../lib/session";

export interface FeedPoint {
  price: string;
  timestamp: number;
}
export interface SipAssetView {
  code: string;
  issuer: string;
  contractId: string;
  name: string;
  basePrice: string;
  decimals: number;
  feeds: { a: FeedPoint | null; b: FeedPoint | null } | null;
}
export interface SipConfig {
  enabled: boolean;
  reason?: string;
  sip?: string;
  keeperConfigured?: boolean;
  underlying?: { asset: string; contractId: string };
  venue?: { kind: string; router: string };
  feeds?: { a: { id: string }; b: { id: string } };
  assets?: SipAssetView[];
  priceError?: string | null;
  /** The lending pool, or null on a server set up before it existed. */
  lend?: { contractId: string; seededBy: string } | null;
}

export type Wallet = NonNullable<ReturnType<typeof useSession>["wallet"]>;

/** Everything the page reads from chain for one person. */
export interface Positions {
  /** Balances by contract id, tUSDC included. null: the account can't hold it yet. */
  holdings: Record<string, bigint | null>;
  pool: LendPool | null;
  account: LendAccount | null;
  summary: PositionSummary;
}

/** What every sheet on this page needs. */
export interface SheetProps {
  wallet: Wallet;
  cfg: SipConfig;
  positions: Positions;
  onBusy: (busy: boolean) => void;
  /** Close the sheet and read the positions again. */
  onDone: () => Promise<void>;
  /** Swap this sheet for the one that moves private tUSDC to the public balance. */
  onWithdraw: () => void;
}

/** Contract refusals in plain words; anything else unchanged for `humanError`. */
export async function plain<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    const why = investReason(e);
    throw why ? new Error(why) : e;
  }
}

/** Let the account hold `a` (a trustline). It signs for that once per asset. */
export async function addToAccount(wallet: Wallet, a: SipAssetView): Promise<void> {
  await submitOperations(wallet.signer, [Operation.changeTrust({ asset: new Asset(a.code, a.issuer) })], wallet.net);
}

/** An asset's everyday name inside a sentence or after a number: "Test stock (made-up company)" is "test stock". */
export const shortName = (a: { name: string } | undefined): string => (a?.name ?? "").replace(/\s*\(.*\)$/, "").toLowerCase();

export type Line = { label: string; value: ReactNode; strong?: boolean };
