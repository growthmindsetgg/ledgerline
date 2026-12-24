/**
 * Approving a pay run when the server lies. The owner's browser is what stands between a hacked server and the
 * owner's signature, so each lie here must be caught before anything is signed. No network: the server and the chain
 * are fakes, the checks are the app's own (src/lib/sealed.ts).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { PAYROLL_PART, SEALED_PAY_WASM_SHA256, payslipId, sealAmount, type ConfidentialWallet } from "@ledgerline/core";
import { approvePayRun, cancelPayRun, checkPayRun } from "../src/lib/sealed.ts";
import type { WorkspaceInfo } from "../src/lib/session.tsx";

const [CONTRACT, TOKEN] = ["CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM", "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526"];
const MONTH = "2027-01";
const key = () => Keypair.random().publicKey();

type Chain = Map<string, { payee: string; commitment: string; status: number }>; // 0 requested, 1 approved, 2 rejected, 3 paid
interface Call {
  fn: string;
  ids: string[];
}

function setup(n: number) {
  const owner = key();
  const chain: Chain = new Map();
  const signed: Call[] = [];
  const hexOf = (v: xdr.ScVal) => Buffer.from(v.bytes()).toString("hex");
  const field = (m: xdr.ScVal, name: string) => m.map()!.find((e) => e.key().sym().toString() === name)!.val();
  const entry = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val });
  const executable = xdr.ContractExecutable.contractExecutableWasm(Buffer.from(SEALED_PAY_WASM_SHA256, "hex"));
  const client = {
    server: { getContractData: async () => ({ val: { contractData: () => ({ val: () => ({ instance: () => ({ executable: () => executable }) }) }) } }) },
    simulate: async (_: string, fn: string, args: xdr.ScVal[]) => {
      if (fn !== "claim") return new Address(fn === "owner" ? owner : TOKEN).toScVal();
      const c = chain.get(hexOf(args[0]!));
      if (!c) throw new Error("simulate claim failed: Error(Contract, #4002)");
      const bytes = xdr.ScVal.scvBytes(Buffer.from(c.commitment, "hex"));
      return xdr.ScVal.scvMap([entry("commitment", bytes), entry("payee", new Address(c.payee).toScVal()), entry("status", xdr.ScVal.scvU32(c.status))]);
    },
    invoke: async (_: string, fn: string, args: xdr.ScVal[]) => {
      const list = args[0]!.vec()!;
      if (fn === "approve_payroll")
        for (const s of list) chain.set(hexOf(field(s, "id")), { payee: Address.fromScVal(field(s, "payee")).toString(), commitment: hexOf(field(s, "commitment")), status: 1 });
      signed.push({ fn, ids: list.map((s) => hexOf(fn === "cancel" ? s : field(s, "id"))) });
      return { hash: "ab".repeat(32) };
    },
  };
  const wallet = { address: owner, signer: {}, client } as unknown as ConfidentialWallet;
  const ws = { id: "ws", ownerAddress: owner, contracts: { token: TOKEN }, sealed: { contract: CONTRACT, status: "ready", payroll: true } } as unknown as WorkspaceInfo;

  // The honest server's answers. Tests change them.
  const people = Array.from({ length: n }, (_, i) => ({ name: `Person ${i + 1}`, address: key(), amount: String(1_000_000_000 + i) }));
  const team = people.map((p, i) => ({ user_id: `u${i}`, display_name: p.name, stellar_address: p.address, role: "employee", status: "active", approved_address: p.address as string | null }));
  const employees = people.map((_, i) => ({ id: `e${i}`, user_id: `u${i}` }));
  const run = {
    id: "run",
    kind: "regular",
    period: MONTH,
    created_at: "2027-01-05T00:00:00.000Z",
    items: people.map((p, i) => ({ id: `i${i}`, employee_id: `e${i}`, recipient_address: p.address, amount: p.amount, status: "pending", display_name: p.name, claim_id: payslipId(owner, p.address, MONTH, 0) })),
  };
  const offer = {
    contract: CONTRACT,
    slips: people.map((p, i) => ({ item: `i${i}`, claimId: payslipId(owner, p.address, MONTH, 0), payee: p.address, amount: p.amount, ...sealAmount(BigInt(p.amount)), approved: false })),
  };
  const asked: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    asked.push(`${url.split("/").pop()} ${String(init?.body ?? "")}`.trim());
    const answer = url.endsWith("/members") ? team : url.endsWith("/employees") ? employees : url.endsWith("/approval") ? offer : { approved: 1 };
    return new Response(JSON.stringify(answer), { status: 200 });
  }) as typeof fetch;
  return { owner, chain, signed, wallet, ws, team, run, offer, asked, check: () => checkPayRun(wallet, ws, run) };
}

test("an honest run is checked, signed once and reported", async () => {
  const s = setup(3);
  const checked = await s.check();
  assert.deepEqual(checked.slips.map((x) => x.name), ["Person 1", "Person 2", "Person 3"]);
  assert.equal(s.signed.length, 0, "checking signs nothing");
  await approvePayRun(s.wallet, s.ws, s.run.id, checked);
  assert.deepEqual(s.signed, [{ fn: "approve_payroll", ids: s.offer.slips.map((x) => x.claimId) }]);
  assert.deepEqual(s.asked.slice(-2), ['approval {"signing":true}', "approved"]);
  assert.ok((await s.check()).slips.every((x) => x.approved), "opened again, it needs no second signature");
});

test("a large run is signed in parts, and what was signed before a failure is not signed again", async () => {
  const s = setup(PAYROLL_PART + 5);
  await approvePayRun(s.wallet, s.ws, s.run.id, await s.check());
  assert.deepEqual(s.signed.map((c) => c.ids.length), [PAYROLL_PART, 5]);

  const t = setup(3);
  const first = t.offer.slips[0]!;
  t.chain.set(first.claimId, { payee: first.payee, commitment: first.commitment, status: 1 });
  await approvePayRun(t.wallet, t.ws, t.run.id, await t.check());
  assert.deepEqual(t.signed[0]!.ids, t.offer.slips.slice(1).map((x) => x.claimId));
});

test("every lie about a pay run is caught before the owner signs", async () => {
  const thief = key();
  type S = ReturnType<typeof setup>;
  const lies: [string, RegExp, (s: S) => void][] = [
    ["pay goes to another wallet", /changed/, (s) => (s.offer.slips[0]!.payee = thief)],
    ["and the run says so too", /didn't approve/, (s) => (s.offer.slips[0]!.payee = s.run.items[0]!.recipient_address = thief)],
    ["the wallet was never approved", /haven't approved/, (s) => (s.team[0]!.approved_address = null)],
    ["the hidden amount is larger", /hidden amount/, (s) => Object.assign(s.offer.slips[0]!, sealAmount(9_000_000_000n))],
    ["the amount shown is another one", /changed/, (s) => (s.offer.slips[0]!.amount = "5")],
    ["one person twice", /twice/, (s) => s.offer.slips.push({ ...s.offer.slips[0]!, item: "i1" })],
    ["someone who is not in the run", /changed/, (s) => (s.offer.slips[0]!.item = "i9")],
    ["an id for another month", /different payslip/, (s) => (s.offer.slips[0]!.claimId = payslipId(s.owner, s.offer.slips[0]!.payee, "2027-02", 0))],
    ["an id that skips one", /different payslip/, (s) => (s.offer.slips[0]!.claimId = payslipId(s.owner, s.offer.slips[0]!.payee, MONTH, 1))],
    ["a month already paid", /already has/, (s) => s.chain.set(s.offer.slips[0]!.claimId, { payee: s.offer.slips[0]!.payee, commitment: sealAmount(1n).commitment, status: 3 })],
    ["another contract", /different sealed-claims contract/, (s) => (s.offer.contract = TOKEN)],
  ];
  for (const [lie, why, tell] of lies) {
    const s = setup(2);
    tell(s);
    await assert.rejects(s.check(), why, lie);
    assert.equal(s.signed.length, 0, lie);
  }
});

test("a server that changes the run after the owner looked gets no signature", async () => {
  for (const change of [(x: { commitment: string }) => (x.commitment = sealAmount(9n).commitment), (x: { claimId: string }) => (x.claimId = "00".repeat(32))]) {
    const s = setup(2);
    const checked = await s.check();
    change(s.offer.slips[1]!);
    await assert.rejects(approvePayRun(s.wallet, s.ws, s.run.id, checked), /changed while you were looking/);
    assert.equal(s.signed.length, 0);
  }
});

test("cancelling takes back only what is approved and unpaid, and asks for no signature otherwise", async () => {
  const s = setup(3);
  await cancelPayRun(s.wallet, s.ws, s.run);
  assert.equal(s.signed.length, 0);
  await approvePayRun(s.wallet, s.ws, s.run.id, await s.check());
  const [paid, ...open] = s.offer.slips.map((x) => x.claimId) as [string, ...string[]];
  s.chain.get(paid)!.status = 3;
  await cancelPayRun(s.wallet, s.ws, s.run);
  assert.deepEqual(s.signed.at(-1), { fn: "cancel", ids: open });
});
