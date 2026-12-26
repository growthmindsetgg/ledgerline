/** A new company's contracts, reported by a browser and checked on chain: anything but our own code, set up our way, is refused. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { ChainClient } from "stellar-confidential-token-sdk";
import type { Deployments } from "./deployments.ts";
import { companyControl, verifyCompanyContracts } from "./workspace.ts";

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const [token, policy, verifier, auditorRegistry, dollar, elsewhere] = [1, 2, 3, 4, 5, 6].map(contract) as [string, string, string, string, string, string];
const [owner, stranger] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
const [tokenCode, policyCode, otherCode] = ["aa".repeat(32), "bb".repeat(32), "cc".repeat(32)] as [string, string, string];
const d = { verifier, auditorRegistry, underlying: { contractId: dollar }, wasmHashes: { compliant_token: tokenCode, allowlist_policy: policyCode } } as unknown as Deployments;

/** A network with these two contracts on it, as the real ones keep their settings: one-word enum keys. */
function network(change: Partial<Record<"tokenCode" | "policyCode" | "Admin" | "policyAdmin" | "Verifier" | "Auditor" | "UnderlyingAsset" | "listed", string>> = {}) {
  const is = { tokenCode, policyCode, Admin: owner, policyAdmin: owner, Verifier: verifier, Auditor: auditorRegistry, UnderlyingAsset: dollar, listed: policy, ...change };
  const kept = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name)]), val });
  const at = (name: "Admin" | "Verifier" | "Auditor" | "UnderlyingAsset") => kept(name, new Address(is[name]).toScVal());
  const config = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("policy"), val: new Address(is.listed).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("sac_passthrough"), val: nativeToScVal(false) }),
  ]);
  const wasm = (code: string) => (code === "sac" ? xdr.ContractExecutable.contractExecutableStellarAsset() : xdr.ContractExecutable.contractExecutableWasm(Buffer.from(code, "hex")));
  const instances: Record<string, xdr.ScContractInstance> = {
    [token]: new xdr.ScContractInstance({ executable: wasm(is.tokenCode), storage: [at("Admin"), at("Auditor"), kept("Config", config), at("UnderlyingAsset"), at("Verifier")] }),
    [policy]: new xdr.ScContractInstance({ executable: wasm(is.policyCode), storage: [kept("Admin", new Address(is.policyAdmin).toScVal())] }),
  };
  const getContractData = async (id: string) => {
    const instance = instances[id];
    if (!instance) throw { code: 404, message: `Contract data not found for ${id}` };
    return { val: { contractData: () => ({ val: () => ({ instance: () => instance }) }) } };
  };
  return { server: { getContractData } } as unknown as ChainClient;
}
const check = (change?: Parameters<typeof network>[0], made = { token, policy, owner }) => verifyCompanyContracts(network(change), d, made);

test("a company made with Ledgerline's own contracts is accepted", async () => {
  await check();
});

test("a look-alike token or member list is refused", async () => {
  await assert.rejects(check({ tokenCode: otherCode }), /do not run the code/);
  await assert.rejects(check({ policyCode: otherCode }), /do not run the code/);
  await assert.rejects(check({ tokenCode: "sac" }), /do not run the code/, "a plain Stellar asset runs no code of ours");
  await assert.rejects(check({}, { token: policy, policy: token, owner }), /do not run the code/);
  await assert.rejects(check({}, { token: elsewhere, policy, owner }), (e: { code?: number }) => e.code === 404);
});

test("our own code set up another way is refused", async () => {
  await assert.rejects(check({ Admin: stranger }), /belong to someone else/);
  await assert.rejects(check({ policyAdmin: stranger }), /belong to someone else/);
  await assert.rejects(check({ listed: elsewhere }), /another list of members/);
  for (const part of ["Verifier", "Auditor", "UnderlyingAsset"] as const) await assert.rejects(check({ [part]: elsewhere }), /another verifier, auditor or dollar/, part);
});

test("who controls a company is read from the chain, and what the network leaves out stays unknown", async () => {
  const instance = (admin: string) => new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32)), storage: [new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Admin")]), val: new Address(admin).toScVal() })] });
  const asked: number[] = [];
  const server = (offerEnds: number, gone: string[] = []) =>
    ({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        asked.push(keys.length);
        return {
          latestLedger: 100,
          entries: keys.flatMap((key): unknown[] => {
            if (key.switch().name === "account") return [{ key, val: { account: () => ({ signers: () => [], thresholds: () => Buffer.from([1, 0, 0, 0]) }) } }];
            const id = Address.fromScAddress(key.contractData().contract()).toString();
            if (gone.includes(id)) return [];
            const offer = key.contractData().durability().name === "temporary";
            if (offer && id !== token) return [];
            const val = offer ? new Address(stranger).toScVal() : xdr.ScVal.scvContractInstance(instance(id === policy ? stranger : owner));
            return [{ key, val: { contractData: () => ({ val: () => val }) }, liveUntilLedgerSeq: offer ? offerEnds : 200 }];
          }),
        };
      },
    }) as unknown as Parameters<typeof companyControl>[0];
  const company = { token, policy, owner };
  const [now] = await companyControl(server(150), [company]);
  assert.deepEqual(now, { tokenAdmin: { known: true, admin: owner }, policyAdmin: { known: true, admin: stranger }, pending: [stranger], otherSigners: [], signing: { master: 1, low: 0, medium: 0, high: 0, signers: [] } });
  const [late] = await companyControl(server(99), [company]);
  assert.deepEqual(late!.pending, [], "an offer that ran out is no offer");
  const [missing, broken] = await companyControl(server(99, [policy]), [company, { token: "CTOKEN", policy: "CPOLICY", owner }]);
  assert.deepEqual([missing!.policyAdmin.known, broken!.tokenAdmin.known], [false, false]);
  assert.ok(asked.every((n) => n <= 200));
});
