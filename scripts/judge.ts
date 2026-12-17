/**
 * The judges' sequence: one command that exercises Ledgerline's on-chain core
 * on Stellar testnet with real zero-knowledge proofs, then prints every tx.
 *
 *   pnpm judge
 *
 * Needs only Node 22.12+ and pnpm (no Rust). On a fresh clone it first deploys
 * a private copy of the shared contracts into .local/ (≈1 min): minting tUSDC
 * and registering an auditor key need admin keys that the committed
 * deployments/testnet.json does not publish. The committed file is never touched.
 *
 * Scenario (all accounts are fresh and Friendbot-funded):
 *   1. Owner creates the workspace: confidential token + allowlist via the factory,
 *      workspace auditor key registered, AuditAnchor stream registered.
 *   2. Onboarding: owner, payroll operator, Ana, Ravi get a tUSDC trustline,
 *      are allowlisted, and register on the token (one ZK proof each).
 *   3. Treasury: faucet 2,000 tUSDC to the owner; owner wraps it (public deposit).
 *   4. Payroll run signed by the owner: Ana 300, Ravi 250 (amounts hidden).
 *   5. Capped operator: owner grants the payroll operator a 600 allowance; the
 *      operator pays Ana 300 and Ravi 250 without the owner. Two proofs against
 *      the remaining 50: the contract accepts one and refuses the replay. A
 *      payment proved before the owner revokes is refused after the revoke.
 *   6. Ana withdraws 100 to public tUSDC. Ravi is then removed from the allowlist:
 *      the contract refuses both his withdrawal and an incoming payment to him.
 *   7. Auditor decrypts every amount from chain events and matches the ledger.
 *   8. The audit-log head is anchored on chain.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomInt } from "node:crypto";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import {
  AUDIT_GENESIS,
  CircuitProver,
  ConfidentialWallet,
  TESTNET,
  allowMember,
  auditWorkspace,
  chainHash,
  createWorkspaceToken,
  faucetPay,
  formatAmount,
  friendbotFund,
  generateAuditorKey,
  parseAmount,
  parseContractErrorCode,
  registerAuditorKey,
  removeMember,
  secretSigner,
  type AuditEventBody,
  type CircuitName,
  type Deployments,
  type ProverFactory,
  type WorkspaceContracts,
} from "@ledgerline/core";
import { LOCAL_DIR, ensureLocalDeployment, loadCircuit } from "@ledgerline/core/node";
import { ChainClient } from "@ledgerline/core";

const net = TESTNET;
const rows: { step: string; result: string; tx?: string }[] = [];
const record = (step: string, result: string, tx?: string | null) => {
  rows.push({ step, result, tx: tx ?? undefined });
  console.log(`  ${tx ? "✓" : "·"} ${step} — ${result}${tx ? `  ${net.explorerTx(tx)}` : ""}`);
};

const proverCache = new Map<CircuitName, CircuitProver>();
const provers: ProverFactory = (name) => {
  let p = proverCache.get(name);
  if (!p) proverCache.set(name, (p = new CircuitProver(loadCircuit(name))));
  return p;
};

/** Run `submit`, which must be rejected by the contract (simulation or on-chain failure), and record the reason. */
async function expectChainRefusal(step: string, submit: () => Promise<string>): Promise<void> {
  let hash: string;
  try {
    hash = await submit();
  } catch (e) {
    const msg = String((e as Error).message);
    if (!/simulate|failed on-chain|rejected/.test(msg)) throw e; // a client-side error would not prove anything
    const code = parseContractErrorCode(msg);
    record(step, `REFUSED by the contract in simulation, so it never lands${code ? ` (contract error ${code})` : ""}`);
    return;
  }
  throw new Error(`${step}: expected the contract to refuse, but tx ${hash} succeeded`);
}

async function main() {
  const t0 = Date.now();
  const { d, secrets, source } = await ensureLocalDeployment();
  const { deployer, issuer } = secrets;
  console.log(`Using the ${source} deployment (verifier ${d.verifier})`);
  const deployerSigner = secretSigner(deployer, net);
  const issuerSigner = secretSigner(issuer, net);

  console.log("\n1. Workspace");
  const people = { owner: Keypair.random(), operator: Keypair.random(), ana: Keypair.random(), ravi: Keypair.random() };
  await Promise.all(Object.values(people).map((kp) => friendbotFund(kp.publicKey(), net)));
  const ownerSigner = secretSigner(people.owner.secret(), net);

  const auditorId = randomInt(1_000_000, 2 ** 31);
  const auditor = generateAuditorKey();
  record("register workspace auditor key", `auditor_id ${auditorId}`, await registerAuditorKey(d, deployerSigner, auditorId, auditor.publicKey, net));
  const created = await createWorkspaceToken(d, ownerSigner, auditorId, net);
  const ws: WorkspaceContracts = { token: created.token, policy: created.policy, auditorId };
  record("create workspace token + allowlist (factory)", `token ${ws.token}`);

  const wallet = (kp: Keypair) =>
    new ConfidentialWallet({ secret: kp.secret(), workspace: ws, deployments: d, provers, fromLedger: created.fromLedger, net });
  const W = { owner: wallet(people.owner), operator: wallet(people.operator), ana: wallet(people.ana), ravi: wallet(people.ravi) };

  console.log("\n2. Onboarding (trustline, allowlist, register with a ZK proof)");
  for (const [name, w] of Object.entries(W)) {
    record(`${name}: tUSDC trustline`, "added", await w.ensureTrustline());
    record(`${name}: allowlisted by owner`, "allowed", await allowMember(d, ws, ownerSigner, w.address, net));
    const t = Date.now();
    const regTx = await w.register();
    record(`${name}: register on token`, `ZK proof + submit ${((Date.now() - t) / 1000).toFixed(1)}s`, regTx);
  }

  console.log("\n3. Treasury");
  record("faucet 2,000 tUSDC to owner", "public payment", await faucetPay(d, issuerSigner, W.owner.address, parseAmount("2000"), net));
  const dep = await W.owner.deposit(parseAmount("2000"));
  record("owner wraps 2,000 tUSDC into confidential balance", "deposit (amount public)", dep.depositTx);
  record("owner merge", "receiving → spendable", dep.mergeTx);

  console.log("\n4. Payroll run signed by the owner (amounts hidden on chain)");
  record("pay Ana", "confidential transfer", await W.owner.pay(W.ana.address, parseAmount("300")));
  record("pay Ravi", "confidential transfer", await W.owner.pay(W.ravi.address, parseAmount("250")));

  console.log("\n5. Capped payroll operator (on-chain allowance)");
  const liveUntil = (await W.owner.client.latestLedger()) + 3 * 17_280; // ~3 days
  record("owner grants operator a 600 allowance (~3 days)", "set_spender", await W.owner.setSpender(W.operator.address, parseAmount("600"), liveUntil));
  record("operator pays Ana from allowance", "spender transfer", await W.operator.payFromAllowance(W.owner.address, W.ana.address, parseAmount("300")));
  record("operator pays Ravi from allowance", "spender transfer", await W.operator.payFromAllowance(W.owner.address, W.ravi.address, parseAmount("250")));
  const left = await W.operator.allowanceFrom(W.owner.address);
  record("operator allowance remaining", `${formatAmount(left?.v ?? 0n)} tUSDC (${left?.status})`);

  // Two valid proofs against the same remaining 50: the chain accepts one and must refuse the replay.
  const first = await W.operator.proveAllowancePayment(W.owner.address, W.ana.address, parseAmount("30"));
  const second = await W.operator.proveAllowancePayment(W.owner.address, W.ravi.address, parseAmount("30"));
  record("operator spends 30 of the remaining 50", "spender transfer", await W.operator.submitAllowancePayment(first));
  await expectChainRefusal("operator replays a second 30 against the same 50", () => W.operator.submitAllowancePayment(second));

  // A proof built while the allowance was live, submitted after the owner revokes.
  const afterRevoke = await W.operator.proveAllowancePayment(W.owner.address, W.ana.address, parseAmount("10"));
  record("owner revokes operator", "revoke_spender", await W.owner.revokeSpender(W.operator.address));
  await expectChainRefusal("operator submits a pre-built payment after revoke", () => W.operator.submitAllowancePayment(afterRevoke));

  console.log("\n6. Employee withdrawal");
  record("Ana withdraws 100 to public tUSDC", "withdraw (amount public)", await W.ana.withdraw(parseAmount("100")));

  // Offboarding premise: the token checks the allowlist on withdrawals too, so a closed account can no longer
  // cash out. That is why Ledgerline offboards in two steps (cash-out window first, then allowlist removal).
  console.log("\n6b. Closing an account (allowlist removal)");
  record("owner removes Ravi from the allowlist", "disallow", await removeMember(d, ws, ownerSigner, W.ravi.address, net));
  await expectChainRefusal("Ravi tries to withdraw after removal", () => W.ravi.withdraw(parseAmount("10")));
  await expectChainRefusal("owner tries to pay Ravi after removal", () => W.owner.pay(W.ravi.address, parseAmount("10")));

  console.log("\n7. Balances (decrypted by each holder) and auditor view");
  for (const [name, w] of Object.entries(W)) {
    const b = await w.balances();
    record(`${name} balance`, `confidential ${formatAmount(b.spendable + b.receiving)} · public ${formatAmount(b.publicBalance ?? 0n)} tUSDC`);
  }
  const audited = await auditWorkspace(d, ws.token, auditor.secret, created.fromLedger, net);
  const label = (a: string) => Object.entries(W).find(([, w]) => w.address === a)?.[0] ?? a.slice(0, 6);
  for (const e of audited) {
    record(e.type === "deposit" ? "public deposit (amount visible to all)" : e.type === "withdraw" ? "public withdraw (auditor channel opened)" : `auditor decrypts ${e.type}`, `${label(e.from)} → ${label(e.to)} ${formatAmount(e.amount)} tUSDC${e.spender ? ` (by ${label(e.spender)})` : ""}`);
  }
  const paidToAna = audited.filter((e) => e.to === W.ana.address && e.type !== "withdraw").reduce((s, e) => s + e.amount, 0n);
  if (paidToAna !== parseAmount("630")) throw new Error(`auditor total to Ana ${paidToAna} != 630`);
  record("auditor totals match the payroll ledger", "Ana received 630.00 (300 owner + 330 operator)");

  console.log("\n8. Audit log anchor");
  const events: AuditEventBody[] = rows.map((r, i) => ({
    seq: i + 1,
    workspaceId: ws.token,
    actor: "judge-script",
    action: r.step,
    subject: r.tx ?? "",
    data: { result: r.result },
    at: new Date().toISOString(),
  }));
  let head = AUDIT_GENESIS;
  for (const ev of events) head = await chainHash(head, ev);
  const wsId = createHash("sha256").update(ws.token).digest();
  const anchorClient = new ChainClient({ rpcUrl: net.rpcUrl, networkPassphrase: net.passphrase, contracts: { token: "", verifier: d.verifier, auditor: d.auditorRegistry } });
  const reg = await anchorClient.invoke(d.auditAnchor, "register", [xdr.ScVal.scvBytes(wsId), new Address(W.owner.address).toScVal()], ownerSigner);
  record("register audit stream (writer = owner)", "AuditAnchor.register", reg.hash);
  const anc = await anchorClient.invoke(
    d.auditAnchor,
    "anchor",
    [xdr.ScVal.scvBytes(wsId), xdr.ScVal.scvU64(new xdr.Uint64(BigInt(events.length))), xdr.ScVal.scvBytes(Buffer.from(head, "hex"))],
    ownerSigner,
  );
  record("anchor audit-log head", `seq ${events.length}, head ${head.slice(0, 16)}…`, anc.hash);

  for (const p of proverCache.values()) await p.destroy();

  const out = {
    ranAt: new Date().toISOString(),
    seconds: Math.round((Date.now() - t0) / 1000),
    workspace: ws,
    accounts: Object.fromEntries(Object.entries(W).map(([k, w]) => [k, w.address])),
    steps: rows.map((r) => ({ ...r, link: r.tx ? net.explorerTx(r.tx) : undefined })),
  };
  mkdirSync(LOCAL_DIR, { recursive: true });
  writeFileSync(join(LOCAL_DIR, "judge-run.json"), JSON.stringify({ deployment: source, ...out }, null, 2) + "\n");
  console.log(`\nDone in ${out.seconds}s. ${rows.filter((r) => r.tx).length} transactions. Saved .local/judge-run.json`);
}

main().catch((e) => {
  console.error("\nJUDGE RUN FAILED:", e);
  process.exit(1);
});
