/**
 * Keeps contracts usable. Stellar archives a contract's code and settings when nobody has paid to keep them
 * for long enough, and the next call has to restore them. Our token, verifier and auditor code together are
 * more than one transaction may write, so once they have all been archived every call is refused with
 * "txSorobanInvalid". Here each piece is restored in a transaction of its own, then paid up for months.
 * Anyone may do this for any contract: the signer only pays the fee.
 */
import { Address, Contract, Operation, SorobanDataBuilder, StrKey, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import type { Signer } from "stellar-confidential-token-sdk";
import type { Deployments } from "./deployments.ts";
import { TESTNET, type NetworkConfig } from "./network.ts";
import type { SipDeployment } from "./sip.ts";
import { MAX_INCLUSION_FEE, rpcServer, sendAndWait, whenNotBusy } from "./tx.ts";

const LEDGERS_PER_DAY = 86_400 / 5;
/** Pay up again when less than this is left… */
export const RENEW_BELOW_DAYS = 30;
/** …for this long. The network allows about 180 days. */
export const RENEW_TO_DAYS = 90;
/** The most entries one RPC request may ask for. */
const RPC_KEYS = 200;

export const codeKey = (wasmHash: string) => xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash, "hex") }));
export const instanceKey = (contractId: string) => new Contract(contractId).getFootprint();

/** What every company on this deployment depends on, plus the companies' own contracts. */
export function sharedKeys(d: Pick<Deployments, "wasmHashes" | "underlying" | "verifier" | "auditorRegistry" | "factory" | "auditAnchor">, contracts: string[] = []): xdr.LedgerKey[] {
  const ids = [d.verifier, d.auditorRegistry, d.factory, d.auditAnchor, d.underlying.contractId, ...contracts];
  return [...Object.values(d.wasmHashes).map(codeKey), ...[...new Set(ids)].filter((id) => StrKey.isValidContract(id)).map(instanceKey)];
}

/** What `holder` (a contract) holds of a Stellar asset. An account's balance is a trustline, which is never archived. */
export const balanceKey = (asset: string, holder: string) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(asset).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Balance"), new Address(holder).toScVal()]),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );

/** What the Invest screen depends on: the plans, the lending pool, both feeds, the exchange, the test assets, and what the pools hold. */
export function investKeys(s: Pick<SipDeployment, "sip" | "lend" | "feeds" | "venue" | "underlying" | "assets" | "pools" | "wasmHashes">): xdr.LedgerKey[] {
  const ids = [s.sip, s.lend?.contractId, s.feeds.a.id, s.feeds.b.id, s.venue.router, s.venue.factory, ...s.assets.map((a) => a.contractId), ...s.pools.map((p) => p.pair)];
  const holders = [s.lend?.contractId, ...s.pools.map((p) => p.pair)].filter((id): id is string => !!id);
  const assets = [s.underlying.contractId, ...s.assets.map((a) => a.contractId)];
  return [
    ...Object.values(s.wasmHashes).map(codeKey),
    ...ids.filter((id): id is string => !!id && StrKey.isValidContract(id)).map(instanceKey),
    // A pair that never existed (a pool holds two assets, not all) is skipped by entryLives.
    ...holders.flatMap((h) => assets.map((a) => balanceKey(a, h))),
  ];
}

export interface EntryLife {
  key: xdr.LedgerKey;
  /** "archived" must be restored before use; "expiring" still works. */
  state: "archived" | "expiring" | "ok";
  daysLeft: number;
}

type LifeServer = Pick<rpc.Server, "getLedgerEntries">;

/** How long each entry has left, those needing work first. An entry the network has never heard of is left out. */
export async function entryLives(server: LifeServer, keys: xdr.LedgerKey[]): Promise<EntryLife[]> {
  const lives: EntryLife[] = [];
  for (let i = 0; i < keys.length; i += RPC_KEYS) {
    const r = await server.getLedgerEntries(...keys.slice(i, i + RPC_KEYS));
    for (const e of r.entries) {
      // The RPC reports an archived entry with no expiry ledger, or with one already past.
      const left = (e.liveUntilLedgerSeq ?? 0) - r.latestLedger;
      const daysLeft = Math.max(0, left / LEDGERS_PER_DAY);
      lives.push({ key: e.key, daysLeft, state: left < 0 ? "archived" : daysLeft < RENEW_BELOW_DAYS ? "expiring" : "ok" });
    }
  }
  const order = { archived: 0, expiring: 1, ok: 2 };
  return lives.sort((a, b) => order[a.state] - order[b.state] || a.daysLeft - b.daysLeft);
}

async function submit(server: rpc.Server, signer: Signer, op: xdr.Operation, data: SorobanDataBuilder, what: string, net: NetworkConfig): Promise<string> {
  const tx = new TransactionBuilder(await server.getAccount(signer.publicKey), { fee: MAX_INCLUSION_FEE, networkPassphrase: net.passphrase })
    .addOperation(op)
    .setSorobanData(data.build())
    .setTimeout(180)
    .build();
  const signed = TransactionBuilder.fromXDR(await signer.sign((await whenNotBusy(() => server.prepareTransaction(tx))).toXDR()), net.passphrase);
  return (await sendAndWait(server, signed, what)).hash;
}

export interface KeepAliveResult {
  restored: string[];
  extended: string[];
  /** Entries that still need work: this call ran out of time, or they failed. */
  left: number;
  errors: string[];
}

/**
 * Restore what is archived and renew what is about to be, one entry per transaction, until `budgetMs` runs out.
 * `turn` wraps each entry's transactions, for a signer that has other work to share its sequence number with.
 */
export async function keepAlive(signer: Signer, keys: xdr.LedgerKey[], opts: { net?: NetworkConfig; budgetMs?: number; server?: rpc.Server; turn?: (work: () => Promise<void>) => Promise<void> } = {}): Promise<KeepAliveResult> {
  const net = opts.net ?? TESTNET;
  const server = opts.server ?? rpcServer(net);
  const turn = opts.turn ?? ((work) => work());
  const until = Date.now() + (opts.budgetMs ?? Infinity);
  const due = (await entryLives(server, keys)).filter((l) => l.state !== "ok");
  const out: KeepAliveResult = { restored: [], extended: [], left: due.length, errors: [] };
  for (const { key, state } of due) {
    if (Date.now() > until) break;
    // One entry that can't be renewed must not cost the others their turn.
    try {
      await turn(async () => {
        if (state === "archived") {
          out.restored.push(await submit(server, signer, Operation.restoreFootprint({}), new SorobanDataBuilder().setReadWrite([key]), "the restore", net));
        }
        const extendTo = Math.floor(RENEW_TO_DAYS * LEDGERS_PER_DAY);
        out.extended.push(await submit(server, signer, Operation.extendFootprintTtl({ extendTo }), new SorobanDataBuilder().setReadOnly([key]), "the extension", net));
      });
      out.left--;
    } catch (e) {
      out.errors.push((e as Error).message);
    }
  }
  return out;
}
