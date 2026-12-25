/** Saving a new company while the network is away: the owner hears that, not that their contracts are wrong. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, StrKey, rpc, xdr } from "@stellar/stellar-sdk";
import type { HTTPException } from "hono/http-exception";
import "./made-up-deployment.ts";
process.env.LEDGERLINE_DB = ":memory:";
const [tokenCode, policyCode] = ["aa".repeat(32), "bb".repeat(32)];
const d = JSON.parse(process.env.LEDGERLINE_DEPLOYMENT!);
d.wasmHashes = { compliant_token: tokenCode, allowlist_policy: policyCode };
process.env.LEDGERLINE_DEPLOYMENT = JSON.stringify(d);
const { verifyWorkspaceToken } = await import("./workspace-service.ts");

const [token, policy] = [1, 2].map((n) => StrKey.encodeContract(Buffer.alloc(32, n))) as [string, string];
const [owner, agent] = [Keypair.random().publicKey(), Keypair.random().publicKey()];

/** The company's two contracts as the network keeps them. */
const kept = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name)]), val });
const at = (name: string, a: string) => kept(name, new Address(a).toScVal());
const listed = xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("policy"), val: new Address(policy).toScVal() })]);
const instance = (code: string, storage: xdr.ScMapEntry[]) =>
  new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(code, "hex")), storage });
const contracts: Record<string, xdr.ScContractInstance> = {
  [token]: instance(tokenCode, [at("Admin", owner), at("Auditor", d.auditorRegistry), kept("Config", listed), at("UnderlyingAsset", d.underlying.contractId), at("Verifier", d.verifier)]),
  [policy]: instance(policyCode, [at("Admin", owner)]),
};

/** What the SDK throws when a call gets no answer: axios's own kind of error, never a plain one. */
class AxiosError extends Error {}

const network = rpc.Server.prototype as unknown as Record<string, unknown>;
const check = () => verifyWorkspaceToken(token, policy, owner, agent);
const says = (status: number, words: RegExp) => (e: HTTPException) => (assert.match(e.message, words), e.status === status);

test("no answer, contracts not there yet, and a real problem each say what they are", async (t) => {
  const wait = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((f: () => void, ms?: number, ...a: []) => wait(f, ms === 1500 ? 0 : ms, ...a)) as typeof setTimeout);

  // Tests run offline, so nothing answers. The SDK reports that as contracts that don't exist.
  await assert.rejects(check(), says(503, /couldn't reach the Stellar network/));

  t.mock.method(network, "getContractData" as never, (async (id: string) => ({ val: { contractData: () => ({ val: () => ({ instance: () => contracts[id] }) }) } })) as never);
  t.mock.method(network, "simulateTransaction" as never, (async () => Promise.reject(new AxiosError("connect ECONNREFUSED"))) as never);
  await assert.rejects(check(), says(503, /couldn't reach the Stellar network/), "the network left before the agent's role was read");

  const role = (retval: xdr.ScVal) => t.mock.method(network, "simulateTransaction" as never, (async () => ({ transactionData: {}, result: { retval }, latestLedger: 1 })) as never);
  role(xdr.ScVal.scvVoid());
  await assert.rejects(check(), says(400, /does not hold the allowlist manager role/));
  role(xdr.ScVal.scvU32(0));
  await check();

  t.mock.method(network, "getContractData" as never, (async () => Promise.reject({ code: 404, message: "not found" })) as never);
  t.mock.method(network, "getHealth" as never, (async () => ({ status: "healthy", latestLedger: 1 })) as never);
  await assert.rejects(check(), says(400, /doesn't know these contracts yet/));
});
