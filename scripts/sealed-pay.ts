/**
 * SealedPay end to end on Stellar testnet, with real zero-knowledge proofs:
 *
 *   pnpm judge:sealed
 *
 * Ana files a claim with a hidden amount, a manager approves it, and the
 * expense operator pays it. Then the owner approves a pay run and it is paid.
 * Along the way every way a hacked operator server could cheat is attempted,
 * and each must be refused by the chain. Exits non-zero if
 * a step fails or an attack gets through.
 */
import { createHash, randomBytes, randomInt } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Address, Keypair, Operation, rpc, xdr } from "@stellar/stellar-sdk";
import {
  CircuitProver,
  ConfidentialWallet,
  Fp,
  SpenderWallet,
  TESTNET,
  allowMember,
  approvePayroll,
  auditWorkspace,
  buildRegisterWitness,
  buildSpenderTransferWitness,
  cancelSealed,
  commit,
  createWorkspaceToken,
  deriveKeys,
  encodeRegisterData,
  encodeSpenderTransferData,
  newClaimId,
  addressToField,
  faucetPay,
  formatAmount,
  friendbotFund,
  generateAuditorKey,
  parseAmount,
  parseContractErrorCode,
  payslipId,
  pointFromBytes,
  pointToBytes,
  randomScalar,
  registerAuditorKey,
  rpcServer,
  secretSigner,
  submitOperations,
  toBytes32BE,
  type CircuitName,
  type ProverFactory,
  type Signer,
} from "@ledgerline/core";
import { LOCAL_DIR, REPO_ROOT, ensureLocalDeployment, loadCircuit } from "@ledgerline/core/node";

const net = TESTNET;
const server = rpcServer(net);
const cache = new Map<CircuitName, CircuitProver>();
const provers: ProverFactory = (name) => {
  let p = cache.get(name);
  if (!p) cache.set(name, (p = new CircuitProver(loadCircuit(name))));
  return p;
};

const steps: { step: string; result: string; tx?: string }[] = [];
const record = (step: string, result: string, tx?: string) => {
  steps.push({ step, result, tx });
  console.log(`  ${step}: ${result}${tx ? `  ${net.explorerTx(tx)}` : ""}`);
};
const addr = (a: string) => new Address(a).toScVal();
const bytes = (b: Uint8Array) => xdr.ScVal.scvBytes(Buffer.from(b));

/** Whether a failed transaction was refused for missing authorization (and not, say, for running out of resources). */
async function refusedForAuth(hash: string): Promise<boolean> {
  const body = { jsonrpc: "2.0", id: 1, method: "getTransaction", params: { hash, xdrFormat: "json" } };
  const res = await fetch(net.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const { result } = (await res.json()) as { result: { status: string; diagnosticEventsJson?: unknown } };
  const events = JSON.stringify(result.diagnosticEventsJson ?? "");
  return result.status === "FAILED" && events.includes('"auth":"invalid_action"') && events.includes("require_auth");
}

/** Runs an attack, which the chain must refuse with contract error `code`, or for missing authorization. */
async function mustRefuse(attack: string, code: number | "auth", run: () => Promise<unknown>) {
  let message: string;
  try {
    await run();
  } catch (e) {
    message = String((e as Error).message);
    if (!/simulate|failed on-chain|rejected/.test(message)) throw e; // our own error would prove nothing
    const hash = /tx ([0-9a-f]{64})/.exec(message)?.[1];
    const got = parseContractErrorCode(message) ?? (hash && (await refusedForAuth(hash)) ? "auth" : undefined);
    if (got !== code) throw new Error(`${attack}: refused with ${got}, expected ${code}: ${message}`);
    record(`ATTACK ${attack}`, `refused (${code === "auth" ? "not authorized by the contract" : `contract error ${code}`})`, hash);
    return;
  }
  throw new Error(`ATTACK SUCCEEDED: ${attack}`);
}

async function main() {
  const t0 = Date.now();
  const { d, secrets } = await ensureLocalDeployment();
  const deployer = secretSigner(secrets.deployer, net);
  const issuer = secretSigner(secrets.issuer, net);

  console.log("\n1. Company, people and the SealedPay contract");
  const kp = { owner: Keypair.random(), manager: Keypair.random(), ana: Keypair.random(), mallory: Keypair.random(), operator: Keypair.random() };
  await Promise.all(Object.values(kp).map((k) => friendbotFund(k.publicKey(), net)));
  const signer = Object.fromEntries(Object.entries(kp).map(([n, k]) => [n, secretSigner(k.secret(), net)])) as Record<keyof typeof kp, Signer>;
  const auditorId = randomInt(1_000_000, 2 ** 31);
  const auditor = generateAuditorKey();
  await registerAuditorKey(d, deployer, auditorId, auditor.publicKey, net);
  const ws = await createWorkspaceToken(d, signer.owner, auditorId, net);
  const wallet = (k: Keypair) => new ConfidentialWallet({ secret: k.secret(), workspace: ws, deployments: d, provers, fromLedger: ws.fromLedger, net });
  const W = { owner: wallet(kp.owner), ana: wallet(kp.ana), mallory: wallet(kp.mallory) };
  const client = W.owner.client;

  const wasm = readFileSync(join(REPO_ROOT, "contracts", "wasm", "sealed_pay.wasm"));
  const up = await submitOperations(signer.operator, [Operation.uploadContractWasm({ wasm })], net);
  const made = await submitOperations(
    signer.operator,
    [Operation.createCustomContract({ address: new Address(kp.operator.publicKey()), wasmHash: Buffer.from(up.returnValue!.bytes()), constructorArgs: [addr(W.owner.address), addr(ws.token)], salt: randomBytes(32) })],
    net,
  );
  const sealedPay = Address.fromScVal(made.returnValue!).toString();
  record("SealedPay deployed", sealedPay, made.hash);
  const call = (who: keyof typeof kp, method: string, ...args: xdr.ScVal[]) => client.invoke(sealedPay, method, args, signer[who]);

  // Allowlisting shares the owner's sequence number, so it runs in order; registrations are independent.
  for (const a of [W.owner.address, W.ana.address, W.mallory.address, sealedPay]) await allowMember(d, ws, signer.owner, a, net);
  await Promise.all(
    Object.values(W).map(async (w) => {
      await w.ensureTrustline();
      await w.register();
    }),
  );

  // The contract's confidential keys: the operator server holds them. They build proofs; they do not authorize anything.
  const keys = deriveKeys(randomScalar(), addressToField(ws.token));
  const reg = buildRegisterWitness(keys, sealedPay);
  const regProof = await provers("register").prove(reg.inputs);
  record("contract opens its own confidential account", "registered with a proof", (await call("owner", "register", xdr.ScVal.scvU32(auditorId), encodeRegisterData(reg, regProof.proof))).hash);
  await call("owner", "set_approver", addr(kp.manager.publicKey()), xdr.ScVal.scvBool(true));

  console.log("\n2. Owner funds the company and gives the contract (not a server) an allowance");
  await faucetPay(d, issuer, W.owner.address, parseAmount("1000"), net);
  await W.owner.deposit(parseAmount("1000"));
  const until = (await client.latestLedger()) + 17_280;
  record("allowance of 500 granted to the contract", "set_spender", await W.owner.setSpender(sealedPay, parseAmount("500"), until));

  const operator = new SpenderWallet({ client, keys, address: sealedPay });
  const auditorKey = await client.auditorKey(auditorId);
  /** What the operator server does: prove a transfer out of the contract's allowance. */
  const prove = async (to: string, amount: bigint) => {
    const allowance = await operator.allowanceForProof(W.owner.address);
    const recipient = (await client.confidentialBalance(to))!;
    const w = buildSpenderTransferWitness({
      keys,
      allowance: { dvk: allowance.dvk, sigmaA: allowance.sigmaA, v: allowance.v },
      amount,
      pvkRecipient: recipient.viewingPublicKey,
      kAudR: auditorKey,
      kAudS: auditorKey,
    });
    const { proof } = await provers("spender_transfer").prove(w.inputs);
    return { data: encodeSpenderTransferData(w, proof), blinding: w.recipientView.rTransfer };
  };
  const delta = (transfer: bigint, claim: bigint) => bytes(toBytes32BE(Fp.create(transfer - claim)));

  console.log("\n3. Ana claims a hidden amount; a manager approves it");
  const amount = parseAmount("42.50");
  const r = randomScalar();
  const sealed = commit(amount, r);
  const id = Buffer.from(newClaimId(W.ana.address), "hex");
  const honest = await prove(W.ana.address, amount);
  await mustRefuse("Mallory files under Ana's id first", 4010, () => call("mallory", "request", bytes(id), addr(W.mallory.address), bytes(pointToBytes(sealed))));
  record("Ana files the claim", "amount sealed", (await call("ana", "request", bytes(id), addr(W.ana.address), bytes(pointToBytes(sealed)))).hash);

  const pay = (x: { data: xdr.ScVal; blinding: bigint }, claim: Uint8Array = id, blinding = r) => call("operator", "pay", bytes(claim), delta(x.blinding, blinding), x.data);
  await mustRefuse("operator pays before anyone approved", 4006, () => pay(honest));
  await mustRefuse("Ana approves her own claim", 4003, () => call("ana", "approve", addr(W.ana.address), bytes(id), bytes(pointToBytes(sealed))));

  // The manager opens the sealed amount on the chain's copy before signing.
  const onChain = await client.simulate(sealedPay, "claim", [bytes(id)]);
  const stored = onChain.map()!.find((e) => e.key().sym().toString() === "commitment")!.val().bytes();
  if (!pointFromBytes(new Uint8Array(stored)).equals(commit(amount, r))) throw new Error("the claim on chain does not open to 42.50");
  record("manager opens it (42.50) and approves", "approved", (await call("manager", "approve", addr(kp.manager.publicKey()), bytes(id), bytes(stored))).hash);

  // The owner removes that manager, then adds them back: the approval they had given is gone for good.
  const setManager = (on: boolean) => call("owner", "set_approver", addr(kp.manager.publicKey()), xdr.ScVal.scvBool(on));
  await setManager(false);
  await mustRefuse("operator pays on the approval of someone removed since", 4006, () => pay(honest));
  await setManager(true);
  await mustRefuse("operator pays on it once they are back", 4006, () => pay(honest));
  record("manager approves again", "approved", (await call("manager", "approve", addr(kp.manager.publicKey()), bytes(id), bytes(stored))).hash);

  console.log("\n4. A hacked operator server, holding every key it has, tries to cheat");
  const over = await prove(W.ana.address, amount + 1n);
  await mustRefuse("pays one unit more than approved", 4007, () => pay(over));
  const drain = await prove(W.mallory.address, parseAmount("400"));
  await mustRefuse("drains 400 to Mallory under Ana's claim", 4007, () => pay(drain));
  const redirect = await prove(W.mallory.address, amount);
  await mustRefuse("sends the approved amount to Mallory", 3506, () => pay(redirect));
  await mustRefuse("skips SealedPay and calls the token directly", "auth", () =>
    client.invoke(ws.token, "confidential_transfer_from", [addr(sealedPay), addr(W.owner.address), addr(W.mallory.address), drain.data], signer.operator),
  );

  console.log("\n5. The honest payment");
  const paid = await pay(honest);
  record("operator pays the approved claim", "paid, amount hidden", paid.hash);
  const again = await prove(W.ana.address, amount);
  await mustRefuse("pays the same claim twice", 4006, () => pay(again));
  await mustRefuse("files the same receipt again", 4001, () => call("ana", "request", bytes(id), addr(W.ana.address), bytes(pointToBytes(sealed))));

  console.log("\n6. The owner approves a pay run: one signature, and only those people are paid those amounts");
  const salary = parseAmount("100");
  const rSalary = randomScalar();
  const slip = (month: string) => ({ claimId: payslipId(W.owner.address, W.ana.address, month, 0), payee: W.ana.address, commitment: Buffer.from(pointToBytes(commit(salary, rSalary))).toString("hex") });
  const [january, february] = [slip("2027-01"), slip("2027-02")];
  const [jan, feb] = [january, february].map((s) => Buffer.from(s.claimId, "hex")) as [Buffer, Buffer];
  await mustRefuse("the operator approves a pay run itself", "auth", () => approvePayroll(client, signer.operator, sealedPay, [january]));
  await mustRefuse("Ana takes her payslip's id to block the run", 4010, () => call("ana", "request", bytes(jan), addr(W.ana.address), bytes(pointToBytes(sealed))));
  record("owner approves pay for January and February", "approved", await approvePayroll(client, signer.owner, sealedPay, [january, february]));
  await mustRefuse("the manager stops someone's pay", 4003, () => call("manager", "reject", addr(kp.manager.publicKey()), bytes(jan)));
  const raise = await prove(W.ana.address, salary + 1n);
  await mustRefuse("pays one unit more than the payslip", 4007, () => pay(raise, jan, rSalary));
  const stolen = await prove(W.mallory.address, salary);
  await mustRefuse("sends the pay to Mallory", 3506, () => pay(stolen, jan, rSalary));
  record("operator pays January", "paid, amount hidden", (await pay(await prove(W.ana.address, salary), jan, rSalary)).hash);
  const twice = await prove(W.ana.address, salary);
  await mustRefuse("pays January twice", 4006, () => pay(twice, jan, rSalary));
  await mustRefuse("has the owner approve January again", 4001, () => approvePayroll(client, signer.owner, sealedPay, [january]));
  record("owner cancels February", "cancelled", await cancelSealed(client, signer.owner, sealedPay, [february.claimId]));
  await mustRefuse("pays February all the same", 4006, () => pay(twice, feb, rSalary));

  console.log("\n7. Check the money and the cost");
  const ana = await W.ana.balances();
  const mallory = await W.mallory.balances();
  const left = (await operator.allowance(W.owner.address))!;
  const audited = (await auditWorkspace(d, ws.token, auditor.secret, ws.fromLedger, net)).filter((e) => e.type === "spender_transfer");
  const ok = ana.receiving === amount + salary && mallory.receiving + mallory.spendable === 0n && left.v === parseAmount("357.50") && audited.map((e) => e.amount).sort().join() === [amount, salary].sort().join() && audited.every((e) => e.to === W.ana.address);
  if (!ok) throw new Error(`money check failed: ana ${ana.receiving}, mallory ${mallory.receiving}, allowance ${left.v}, audited ${audited.length}`);
  record("money check", `Ana got ${formatAmount(ana.receiving)}, Mallory 0, allowance left ${formatAmount(left.v)}, auditor reads ${audited.map((e) => formatAmount(e.amount)).join(" and ")}`);

  const tx = (await server.getTransaction(paid.hash)) as rpc.Api.GetSuccessfulTransactionResponse;
  const res = tx.envelopeXdr.v1().tx().ext().sorobanData().resources();
  const cost = { instructions: res.instructions(), limit: 400_000_000, feeXlm: Number(tx.resultXdr.feeCharged().toString()) / 1e7 };
  record("cost of the sealed payment", `${(cost.instructions / 1e6).toFixed(1)}M of 400M instructions, ${cost.feeXlm} XLM`);

  for (const p of cache.values()) await p.destroy();
  mkdirSync(LOCAL_DIR, { recursive: true });
  const out = { ranAt: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000), sealedPay, token: ws.token, wasmSha256: createHash("sha256").update(wasm).digest("hex"), cost, steps };
  writeFileSync(join(LOCAL_DIR, "sealed-pay-run.json"), JSON.stringify(out, null, 2) + "\n");
  console.log(`\nAll steps passed and every attack was refused, in ${out.seconds}s.`);
  process.exit(0); // the provers can keep Node open
}

main().catch((e) => {
  console.error("\nSEALED PAY RUN FAILED:", e);
  process.exit(1);
});
