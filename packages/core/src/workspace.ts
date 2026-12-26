/**
 * Workspace-level chain operations: create a workspace's confidential token,
 * manage who may hold it, register its auditor key, fund accounts from the
 * tUSDC faucet, and decrypt the workspace's history as its auditor.
 */
import { Address, Asset, Contract, Keypair, Operation, StrKey, type rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  type ChainClient,
  H,
  allowUser,
  auditSpenderTransfer,
  auditTransfer,
  auditWithdraw,
  deployAllowlistAndToken,
  disallowUser,
  hybridFetchEvents,
  type IndexerClient,
  isAllowed,
  pointToBytes,
  randomScalar,
  scalarMul,
  type Signer,
} from "stellar-confidential-token-sdk";
import type { Deployments } from "./deployments.ts";
import { TESTNET, type NetworkConfig } from "./network.ts";
import { signingRules, type SigningRules } from "./co-sign.ts";
import { NetworkClient, submitOperations, whenNotBusy } from "./tx.ts";
import type { WorkspaceContracts } from "./wallet.ts";

export function chainClient(d: Deployments, token = "", net: NetworkConfig = TESTNET): ChainClient {
  return new NetworkClient({
    rpcUrl: net.rpcUrl,
    networkPassphrase: net.passphrase,
    contracts: { token, verifier: d.verifier, auditor: d.auditorRegistry },
  });
}

/** The code a contract runs (its sha256, null when it is not a wasm) and what it keeps in its own storage, by name. */
async function contractFacts(client: ChainClient, contract: string): Promise<{ code: string | null; kept: (name: string) => unknown }> {
  const entry: rpc.Api.LedgerEntryResult = await whenNotBusy(() => client.server.getContractData(contract, xdr.ScVal.scvLedgerKeyContractInstance()));
  const instance = entry.val.contractData().val().instance();
  const code = instance.executable();
  return {
    code: code.switch().name === "contractExecutableWasm" ? Buffer.from(code.wasmHash()).toString("hex") : null,
    // Keys are one-word enums: ["Admin"].
    kept: (name) => {
      const e = (instance.storage() ?? []).find((x) => String(scValToNative(x.key())) === name);
      return e && scValToNative(e.val());
    },
  };
}

/**
 * Check the contracts a browser reports for a new company: both run exactly the code Ledgerline published, for this
 * owner and this allowlist, with our verifier, auditor registry and dollar. A look-alike could make up balances, or
 * ask everyone who joins to approve a transfer of their own money.
 */
export async function verifyCompanyContracts(client: ChainClient, d: Deployments, made: { token: string; policy: string; owner: string }): Promise<void> {
  const [token, policy] = await Promise.all([contractFacts(client, made.token), contractFacts(client, made.policy)]);
  if (token.code !== d.wasmHashes.compliant_token || policy.code !== d.wasmHashes.allowlist_policy) {
    throw new Error("these contracts do not run the code Ledgerline published");
  }
  if (token.kept("Admin") !== made.owner || policy.kept("Admin") !== made.owner) throw new Error("these contracts belong to someone else");
  const config = token.kept("Config") as { policy?: string } | undefined;
  if (config?.policy !== made.policy) throw new Error("this token uses another list of members");
  if (token.kept("Verifier") !== d.verifier || token.kept("Auditor") !== d.auditorRegistry || token.kept("UnderlyingAsset") !== d.underlying.contractId) {
    throw new Error("this token was set up with another verifier, auditor or dollar");
  }
}

/** `known` is false when the network has no answer (an archived contract, or none). `admin` is null when it was given up. */
interface ContractAdmin {
  known: boolean;
  admin: string | null;
}

/**
 * Who controls these companies on chain: the admin of both contracts, anyone the admin role has been offered to
 * (OpenZeppelin's two-step transfer keeps the offer in temporary storage), and other keys that can sign for the owner.
 * Forty companies cost one request.
 */
export async function companyControl(
  server: Pick<rpc.Server, "getLedgerEntries">,
  companies: { token: string; policy: string; owner: string }[],
): Promise<{ tokenAdmin: ContractAdmin; policyAdmin: ContractAdmin; pending: string[]; otherSigners: string[]; signing: SigningRules | null }[]> {
  const pendingKey = (contract: string) =>
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({ contract: new Address(contract).toScAddress(), key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("PendingAdmin")]), durability: xdr.ContractDataDurability.temporary() }),
    );
  // An address that isn't one asks for nothing, and so stays unknown.
  const keysOf = (c: (typeof companies)[number]) =>
    StrKey.isValidContract(c.token) && StrKey.isValidContract(c.policy)
      ? [new Contract(c.token).getFootprint(), new Contract(c.policy).getFootprint(), pendingKey(c.token), pendingKey(c.policy), xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(c.owner).xdrAccountId() }))]
      : [];
  const id = (k: xdr.LedgerKey) => k.toXDR("base64");
  const all = companies.map(keysOf);
  const wanted = [...new Map(all.flat().map((k) => [id(k), k])).values()];
  const found = new Map<string, xdr.LedgerEntryData>();
  for (let i = 0; i < wanted.length; i += 200) {
    const r = await whenNotBusy(() => server.getLedgerEntries(...wanted.slice(i, i + 200)));
    // One past its last ledger is no longer there for the contract either.
    for (const e of r.entries) if (!e.liveUntilLedgerSeq || e.liveUntilLedgerSeq >= r.latestLedger) found.set(id(e.key), e.val);
  }
  const adminOf = (k: xdr.LedgerKey | undefined): ContractAdmin => {
    const e = k && found.get(id(k));
    if (!e) return { known: false, admin: null };
    const kept = (e.contractData().val().instance().storage() ?? []).find((x) => String(scValToNative(x.key())) === "Admin");
    return { known: true, admin: kept ? String(scValToNative(kept.val())) : null };
  };
  return all.map(([token, policy, ...rest], i) => {
    const owner = companies[i]!.owner;
    const offered = rest.slice(0, 2).flatMap((k) => (found.has(id(k)) ? [String(scValToNative(found.get(id(k))!.contractData().val()))] : []));
    const account = rest[2] && found.get(id(rest[2]))?.account();
    const signing = account ? signingRules(account) : null;
    return {
      tokenAdmin: adminOf(token),
      policyAdmin: adminOf(policy),
      pending: [...new Set(offered)].filter((a) => a !== owner),
      otherSigners: signing?.signers.map((s) => s.key) ?? [],
      signing,
    };
  });
}

/**
 * Deploy a workspace's allowlist + confidential token through the shared
 * factory. The owner becomes token admin and allowlist admin; `policyManager`
 * (default: the owner) may add and remove members. Ledgerline passes its
 * server-held workspace agent here so invites can be accepted while the owner
 * is offline; the owner, as policy admin, can revoke that role at any time.
 */
export async function createWorkspaceToken(
  d: Deployments,
  owner: Signer,
  auditorId: number,
  net: NetworkConfig = TESTNET,
  policyManager: string = owner.publicKey,
): Promise<WorkspaceContracts & { fromLedger: number }> {
  const client = chainClient(d, "", net);
  const fromLedger = await client.latestLedger();
  const salt = Math.floor(Math.random() * 0xffff_ffff);
  const { policy, token } = await deployAllowlistAndToken(
    client,
    owner,
    { factory: d.factory, underlying: d.underlying.contractId, verifier: d.verifier, auditor: d.auditorRegistry },
    { policyAdmin: owner.publicKey, policyManager, tokenAdmin: owner.publicKey, sacPassthrough: false },
    salt,
  );
  return { token, policy, auditorId, fromLedger };
}

/** Allow `member` to hold the workspace token. `manager` must hold the allowlist manager role. Idempotent. */
export async function allowMember(
  d: Deployments,
  ws: WorkspaceContracts,
  manager: Signer,
  member: string,
  net: NetworkConfig = TESTNET,
): Promise<string | null> {
  const client = chainClient(d, ws.token, net);
  if (await isAllowed(client, ws.policy, member)) return null;
  const r = await allowUser(client, manager, ws.policy, member, manager.publicKey);
  return r.hash;
}

/** Remove `member` from the allowlist (offboarding). */
export async function removeMember(
  d: Deployments,
  ws: WorkspaceContracts,
  manager: Signer,
  member: string,
  net: NetworkConfig = TESTNET,
): Promise<string | null> {
  const client = chainClient(d, ws.token, net);
  if (!(await isAllowed(client, ws.policy, member))) return null;
  const r = await disallowUser(client, manager, ws.policy, member, manager.publicKey);
  return r.hash;
}

/** A fresh auditor key pair. The secret decrypts every amount in the workspace: give it only to the auditor. */
export function generateAuditorKey(): { secret: bigint; publicKey: Uint8Array } {
  const secret = randomScalar();
  return { secret, publicKey: pointToBytes(scalarMul(secret, H)) };
}

/** Register an auditor public key under `auditorId`. Only the registry manager can do this. */
export async function registerAuditorKey(
  d: Deployments,
  registryManager: Signer,
  auditorId: number,
  publicKey: Uint8Array,
  net: NetworkConfig = TESTNET,
): Promise<string> {
  const client = chainClient(d, "", net);
  const r = await client.invoke(
    d.auditorRegistry,
    "register_key",
    [xdr.ScVal.scvU32(auditorId), xdr.ScVal.scvBytes(Buffer.from(publicKey)), new Address(registryManager.publicKey).toScVal()],
    registryManager,
  );
  return r.hash;
}

/** Send public tUSDC from the issuer (the testnet faucet). The recipient needs a trustline. */
export async function faucetPay(
  d: Deployments,
  issuer: Signer,
  to: string,
  amount: bigint,
  net: NetworkConfig = TESTNET,
): Promise<string> {
  const [code, iss] = d.underlying.asset.split(":") as [string, string];
  const r = await submitOperations(
    issuer,
    [Operation.payment({ destination: to, asset: new Asset(code, iss), amount: unitsToDecimal(amount) })],
    net,
  );
  return r.hash;
}

export interface AuditedEntry {
  type: "transfer" | "withdraw" | "spender_transfer" | "deposit";
  ledger: number;
  txHash: string;
  from: string;
  to: string;
  amount: bigint;
  /** For spender transfers, the operator that moved the money. */
  spender?: string;
}

/**
 * Decrypt every amount-carrying event of a workspace token with the auditor
 * secret. Deposits are public anyway and are included for completeness.
 */
export async function auditWorkspace(
  d: Deployments,
  token: string,
  auditorSecret: bigint,
  fromLedger: number,
  net: NetworkConfig = TESTNET,
  /** Events older than the RPC keeps; without it the view covers about the last 7 days. */
  archive?: IndexerClient,
): Promise<AuditedEntry[]> {
  const client = chainClient(d, token, net);
  const { events } = await hybridFetchEvents(client, archive, { fromLedger });
  const out: AuditedEntry[] = [];
  for (const ev of events as any[]) {
    const base = { ledger: Number(ev.ledger ?? 0), txHash: String(ev.txHash ?? "") };
    if (ev.type === "transfer") {
      const a = auditTransfer(auditorSecret, ev);
      out.push({ ...base, type: "transfer", from: ev.from, to: ev.to, amount: a.amount });
    } else if (ev.type === "withdraw") {
      auditWithdraw(auditorSecret, ev); // checks the auditor channel opens; amount is public
      out.push({ ...base, type: "withdraw", from: ev.from, to: ev.to, amount: BigInt(ev.amount) });
    } else if (ev.type === "spender_transfer") {
      const a = auditSpenderTransfer(auditorSecret, ev);
      out.push({ ...base, type: "spender_transfer", from: ev.from, to: ev.to, amount: a.amount, spender: ev.spender });
    } else if (ev.type === "deposit") {
      out.push({ ...base, type: "deposit", from: ev.from, to: ev.to, amount: BigInt(ev.amount) });
    }
  }
  return out;
}

export function unitsToDecimal(units: bigint): string {
  const whole = units / 10_000_000n;
  const frac = (units % 10_000_000n).toString().padStart(7, "0");
  return `${whole}.${frac}`;
}
