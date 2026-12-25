/**
 * Employees who never hold XLM, on Stellar testnet: a company is made, two people join at the same moment, get paid,
 * invest, set up a recurring buy, sign a sealed claim, cash out and leave, with the company's fee account paying every
 * network fee. Then the ways to misuse it.
 *
 *   pnpm judge:sponsor            the deployment the API would pick
 *   pnpm judge:sponsor --hosted   the live site's (.hosted/), the one with investing set up
 *
 * Runs the real API (in this process, on a throwaway database) and the same wallet code as the browser, against
 * whichever deployment the API would use. Exit code 0 only if every step did what it should.
 */
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY ??= Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "off";
if (process.argv.includes("--hosted")) {
  const read = (name: string) => readFileSync(new URL(`../.hosted/${name}`, import.meta.url), "utf8");
  const keys = JSON.parse(read("secrets.json")) as { deployer: string; issuer: string };
  process.env.LEDGERLINE_DEPLOYMENT = read("testnet.json");
  process.env.LEDGERLINE_DEPLOYER_SECRET = keys.deployer;
  process.env.LEDGERLINE_ISSUER_SECRET = keys.issuer;
}
import { readFileSync } from "node:fs";
import { Account, Asset, Contract, FeeBumpTransaction, Keypair, Operation, TransactionBuilder, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  ConfidentialWallet,
  MANAGER_ROLE,
  TESTNET as net,
  approveClaim,
  chainClient,
  createWorkspaceToken,
  fileClaim,
  friendbotFund,
  generateAuditorKey,
  hasRole,
  lendSupply,
  parseAmount,
  prepareInvoke,
  quoteSwap,
  readHoldings,
  readPlan,
  readQuote,
  registerSealedContract,
  rpcServer,
  sealAmount,
  secretSigner,
  sendAndWait,
  setSealedApprover,
  sipArgs,
  sipReason,
  spareXlm,
  submitOperations,
  swap,
  termsToScVal,
  unitsToDecimal,
  type Deployments,
  type FeeSponsor,
  type SipDeployment,
} from "@ledgerline/core";
import { retry } from "./sip-lib.ts";

const { openDb } = await import("../apps/api/src/db.ts");
const { buildApp } = await import("../apps/api/src/app.ts");
const { sep53Digest } = await import("../apps/api/src/auth.ts");
const { NONCE_HEADER, SIGNATURE_HEADER } = await import("../apps/api/src/confirm.ts");
const { nodeProvers } = await import("../apps/api/src/chain.ts");
const app = buildApp(openDb(":memory:"));
const server = rpcServer(net);

let failed = 0;
function record(step: string, pass: boolean, result: string, tx?: string | null) {
  if (!pass) failed++;
  console.log(`  ${pass ? "✓" : "✗"} ${step}: ${result}${tx ? `  ${net.explorerTx(tx)}` : ""}`);
}
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 160);
/** The call must fail with `why` in its message. */
async function refused(step: string, why: RegExp, run: () => Promise<unknown>) {
  try {
    await run();
    record(step, false, "NOT REFUSED");
  } catch (e) {
    record(step, why.test(message(e)), message(e));
  }
}

interface Person { name: string; kp: Keypair; id: string; post: <T>(path: string, body?: unknown) => Promise<T>; get: <T>(path: string) => Promise<T> }
async function signIn(name: string): Promise<Person> {
  const kp = Keypair.random();
  let token = "";
  const ask = async <T>(method: string, path: string, body?: unknown, confirmed: Record<string, string> = {}): Promise<T> => {
    const res = await app.request(path, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: `Bearer ${token}` } : {}), ...confirmed },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json()) as T & { error?: string; confirm?: { nonce: string; message: string } };
    // What the app asks a wallet to confirm, signed with this person's own key and sent again.
    if (res.status === 428 && data.confirm && !confirmed[NONCE_HEADER])
      return ask(method, path, body, { [NONCE_HEADER]: data.confirm.nonce, [SIGNATURE_HEADER]: kp.sign(sep53Digest(data.confirm.message)).toString("base64") });
    if (!res.ok) throw new Error(`${res.status} ${data.error}`);
    return data;
  };
  const ch = await ask<{ message: string }>("POST", "/api/auth/challenge", { address: kp.publicKey() });
  const r = await ask<{ token: string; user: { id: string } }>("POST", "/api/auth/verify", { address: kp.publicKey(), signature: kp.sign(sep53Digest(ch.message)).toString("base64"), displayName: name });
  token = r.token;
  return { name, kp, id: r.user.id, post: (p, b) => ask("POST", p, b), get: (p) => ask("GET", p) };
}
/** An account's XLM from the ledger itself, in stroops; null: no account. */
async function xlmOf(address: string): Promise<bigint | null> {
  const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrAccountId() }));
  const e = (await server.getLedgerEntries(key)).entries[0];
  return e ? BigInt(e.val.account().balance().toString()) : null;
}

async function main() {
  const t0 = Date.now();
  const { deployments: d } = (await (await app.request("/api/chain/config")).json()) as { deployments: Deployments };
  const [usdCode, usdIssuer] = d.underlying.asset.split(":") as [string, string];
  const usd = new Asset(usdCode, usdIssuer);

  console.log("A company, and two people joining at once with no XLM");
  const [olivia, ana, bo] = await Promise.all([signIn("Olivia"), signIn("Ana"), signIn("Bo")]);
  await retry("friendbot", () => friendbotFund(olivia.kp.publicKey(), net));
  const draft = await olivia.post<{ draftId: string; agent: string }>("/api/workspaces/draft");
  const reg = await olivia.post<{ auditorId: number }>("/api/chain/auditor-keys", { publicKeyHex: Buffer.from(generateAuditorKey().publicKey).toString("hex") });
  const made = await createWorkspaceToken(d, secretSigner(olivia.kp.secret(), net), reg.auditorId, net, draft.agent);
  const { id: ws } = await olivia.post<{ id: string }>("/api/workspaces", { draftId: draft.draftId, name: "Sponsor check", token: made.token, policy: made.policy, auditorId: reg.auditorId, fromLedger: made.fromLedger });
  const base = `/api/workspaces/${ws}`;
  const sponsorOf = (p: Person): FeeSponsor => ({
    cover: async (x) => (await p.post<{ xdr: string }>(`${base}/sponsor/cover`, { xdr: x })).xdr,
    setup: async (assets) => (await p.post<{ xdr: string | null }>(`${base}/sponsor/setup`, { assets })).xdr,
  });
  const walletOf = (p: Person, sponsor?: FeeSponsor) =>
    new ConfidentialWallet({ secret: p.kp.secret(), workspace: { token: made.token, policy: made.policy, auditorId: reg.auditorId }, deployments: d, provers: nodeProvers, fromLedger: made.fromLedger, sponsor });
  const [wOlivia, wAna, wBo] = [walletOf(olivia), walletOf(ana, sponsorOf(ana)), walletOf(bo, sponsorOf(bo))];

  for (const p of [ana, bo]) {
    const { code } = await olivia.post<{ code: string }>(`${base}/invites`, { role: "employee", label: p.name });
    await p.post(`/api/invites/${code}/accept`);
  }
  await refused("Ana, before the owner approves her wallet, can't have an account opened", /approve your wallet/, () => wAna.ensureTrustline());
  for (const p of [ana, bo]) await olivia.post(`${base}/members/${p.id}/approve`, { address: p.kp.publicKey() });

  const setUp = async (p: Person, w: ConfidentialWallet) => {
    const opened = await w.ensureTrustline();
    await p.post(`${base}/members/me/allowlist`);
    const tx = await w.register();
    await p.post(`${base}/members/me/registered`, { tx });
    return { opened, tx };
  };
  const [a, b] = await Promise.all([setUp(ana, wAna), setUp(bo, wBo), wOlivia.ensureTrustline().then(async () => void (await setUp(olivia, wOlivia)))]);
  const zero = async (step: string, tx?: string | null) => {
    const left = await Promise.all([ana, bo].map((p) => xlmOf(p.kp.publicKey())));
    record(step, left.every((x) => x === 0n), `Ana holds ${left[0]} and Bo ${left[1]} stroops of XLM`, tx);
  };
  await zero("Ana's account opened and her private balance registered", a.tx);
  await zero("Bo's too, at the same time", b.opened);
  const fee = (await olivia.get<{ sponsor: { address: string } }>(`${base}/sponsor`)).sponsor.address;
  record("The fee account has no power over the company's token", !(await hasRole(chainClient(d, made.token), made.policy, fee, MANAGER_ROLE)), "not an allowlist manager");

  /** A weekly buy as the app sets it up; the keeper's part is played by Olivia, since anyone may run a due buy. */
  const recurringBuy = async (sip: Pick<SipDeployment, "sip" | "underlying">, stock: SipDeployment["assets"][number]) => {
    const { addr, i128, u32, u64 } = sipArgs;
    const call = async (contract: string, method: string, args: xdr.ScVal[], by = wAna.signer) => (await prepareInvoke(contract, method, args, by, net)).submit();
    const { sequence } = await server.getLatestLedger();
    const allowed = await call(sip.underlying.contractId, "approve", [addr(wAna.address), addr(sip.sip), i128(parseAmount("30")), u32(sequence + 17_280)]);
    await zero("Ana allows her plan up to 30", allowed.hash);
    const at = Math.floor(Date.now() / 1000);
    const terms = { asset: stock.contractId, amount: parseAmount("10"), periodSecs: 604_800, startAt: at - 60, endAt: at + 12 * 604_800, maxSlippageBps: 100, maxPrice: null, stepUpBps: 0, maxAmount: 0n };
    const created = await call(sip.sip, "create", [addr(wAna.address), termsToScVal(terms)]);
    const id = Number(scValToNative(created.returnValue!));
    await zero(`Ana sets up weekly buys of 10 (plan ${id})`, created.hash);
    try {
      const q = await readQuote(sip.sip, id, net);
      if (!q.ok) console.log(`  - the first buy was skipped: ${sipReason(q.reason)}`);
      else {
        const buy = await call(sip.sip, "execute", [u64(id)], wOlivia.signer);
        const plan = await readPlan(sip.sip, id, net);
        record("The first buy runs without her", plan.runs === 1, `${plan.runs} buy done`, buy.hash);
        await zero("And costs her no XLM", buy.hash);
      }
      await zero("Ana pauses it", (await call(sip.sip, "pause", [u64(id)])).hash);
      await zero("Ana resumes it", (await call(sip.sip, "resume", [u64(id)])).hash);
    } finally {
      // Always stopped, so the live keeper never buys for a throwaway account.
      const stopped = await call(sip.sip, "cancel", [u64(id)]);
      record("Ana stops it for good", (await readPlan(sip.sip, id, net)).status === "cancelled", "cancelled", stopped.hash);
    }
  };

  console.log("Paid, invested, cashed out, sent on");
  await olivia.post("/api/chain/faucet", { address: olivia.kp.publicKey(), amount: "500" });
  await retry("public balance", async () => {
    if (((await wOlivia.publicBalance()) ?? 0n) < parseAmount("500")) throw new Error("not there yet");
  });
  await wOlivia.deposit(parseAmount("500"));
  record("Ana is paid 200 privately", true, "sent", await wOlivia.pay(ana.kp.publicKey(), parseAmount("200")));
  const before = (await xlmOf(fee))!;
  const out = await wAna.withdraw(parseAmount("150"));
  await zero("Ana moves 150 to her public balance", out);
  await retry("cash out", async () => {
    if (((await wAna.publicBalance()) ?? 0n) < parseAmount("150")) throw new Error("not there yet");
  });
  const sent = await submitOperations(wAna.signer, [Operation.payment({ destination: bo.kp.publicKey(), asset: usd, amount: "20" })], net, "Specimen 1234");
  await zero("Ana sends 20 of it to Bo", sent.hash);
  const memo = await retry("the memo", async () => {
    const res = await fetch(`${net.horizonUrl}/transactions/${sent.hash}`);
    if (!res.ok) throw new Error("not there yet");
    return ((await res.json()) as { memo?: string }).memo;
  });
  record("Her memo went with it", memo === "Specimen 1234", `memo ${memo}`);
  const sip = await ana.get<{ enabled: boolean } & Pick<SipDeployment, "sip" | "venue" | "feeds" | "underlying" | "assets"> & { lend: SipDeployment["lend"] | null }>("/api/sip/config");
  if (sip.enabled) {
    const stock = sip.assets.find((x) => x.code === "tSTOCKTEST") ?? sip.assets[0]!;
    const held = await wAna.hold(new Asset(stock.code, stock.issuer));
    await zero(`Ana's account can hold ${stock.code}`, held);
    const venue = { router: sip.venue.router, tusdc: sip.underlying.contractId, feeds: sip.feeds };
    const q = await quoteSwap(venue, stock.contractId, "buy", parseAmount("10"), undefined, net);
    if (q.problem) console.log(`  - buying skipped: ${q.problem}`);
    else {
      const got = await swap(venue, stock.contractId, q, wAna.signer, net);
      await zero(`Ana buys ${unitsToDecimal(got.amountOut)} ${stock.code}`, got.hash);
    }
    if (sip.lend) await zero("Ana lends 5", (await lendSupply(sip.lend.contractId, parseAmount("5"), wAna.signer, net)).hash);
    await recurringBuy(sip, stock);
  } else console.log("  - investing skipped: not set up for this deployment");
  console.log(`    fees for these: ${unitsToDecimal(before - (await xlmOf(fee))!)} XLM`);

  console.log("A sealed claim");
  await retry("operators", async () => {
    const { operatorsStatus } = await olivia.get<{ operatorsStatus: string }>(base);
    if (operatorsStatus !== "ready") throw new Error(`the operators are ${operatorsStatus}`);
  }, 12);
  const { contract, registration } = await olivia.post<{ contract: string; registration: string | null }>(`${base}/sealed`);
  if (registration) await registerSealedContract(wOlivia.client, wOlivia.signer, contract, reg.auditorId, registration);
  await setSealedApprover(wOlivia.client, wOlivia.signer, contract, wOlivia.address, true);
  await wOlivia.setSpender(contract, parseAmount("100"), (await server.getLatestLedger()).sequence + 17_280);
  await olivia.post(`${base}/sealed/ready`);
  const amount = parseAmount("28.40");
  const claim = await bo.post<{ id: string; status: string; sealed?: boolean }>(`${base}/expenses`, { vendor: "Corner Deli", amount: "28.40", date: new Date().toISOString().slice(0, 10), category: "meals", description: "Specimen, no receipt" });
  record("Bo's claim over the receipt limit, with no receipt, waits for a person", claim.status === "flagged" && !!claim.sealed, `${claim.status}, ${claim.sealed ? "sealed" : "not sealed"}`);
  const s = await bo.post<{ claimId: string; commitment: string }>(`${base}/expenses/${claim.id}/seal`, { blinding: sealAmount(amount).blinding });
  const filed = await fileClaim(wBo.client, wBo.signer, contract, s.claimId, s.commitment);
  await zero("Bo signs the sealed claim", filed);
  await bo.post(`${base}/expenses/${claim.id}/filed`, { tx: filed });
  const privateOf = async (w: ConfidentialWallet) => {
    const { spendable, receiving } = await w.balances();
    return spendable + receiving;
  };
  const boHad = await privateOf(wBo);
  const open = await olivia.get<{ blinding: string; payee: string }>(`${base}/expenses/${claim.id}/sealed?for=approve`);
  await approveClaim(wOlivia.client, wOlivia.signer, contract, s.claimId, { payee: open.payee, amount, blinding: open.blinding });
  await olivia.post(`${base}/expenses/${claim.id}/approve`, {});
  let paid: { id: string; status: string; tx_hash?: string | null; error?: string | null } | undefined;
  for (let i = 0; i < 40 && !["paid", "failed"].includes(paid?.status ?? ""); i++) {
    await new Promise((r) => setTimeout(r, 3_000));
    paid = (await olivia.get<NonNullable<typeof paid>[]>(`${base}/expenses`)).find((x) => x.id === claim.id);
  }
  const rose = (await privateOf(wBo)) - boHad;
  record("Olivia approves it and the contract pays Bo", paid?.status === "paid" && rose === amount, `${paid?.status}, Bo's private balance rose by ${unitsToDecimal(rose)}`, paid?.tx_hash);
  await zero("Bo still needed no XLM", paid?.tx_hash);

  console.log("Misuse");
  const sign = async (ops: xdr.Operation[], by: Keypair, source = by.publicKey()) => {
    const acct = await server.getAccount(source);
    const t = new TransactionBuilder(new Account(source, acct.sequenceNumber()), { fee: "100", networkPassphrase: net.passphrase });
    for (const op of ops) t.addOperation(op);
    const built = t.setTimeout(120).build();
    built.sign(by);
    return built;
  };
  const cover = (x: string) => sponsorOf(ana).cover(x);
  await refused("Taking the fee account's XLM", /only your own/, async () => cover((await sign([Operation.payment({ destination: ana.kp.publicKey(), asset: Asset.native(), amount: "100" })], ana.kp, fee)).toXDR()));
  await refused("Fees for another contract", /contract isn't one/, async () => cover((await sign([new Contract(d.factory).call("anything")], ana.kp)).toXDR()));
  await refused("Fees for someone else's transaction", /only your own/, async () => cover((await sign([Operation.payment({ destination: ana.kp.publicKey(), asset: usd, amount: "1" })], bo.kp)).toXDR()));
  // The fee account's signature is only good for the transaction it covered.
  const covered = TransactionBuilder.fromXDR(await cover((await sign([Operation.payment({ destination: bo.kp.publicKey(), asset: usd, amount: "1" })], ana.kp)).toXDR()), net.passphrase) as FeeBumpTransaction;
  const other = await sign([Operation.payment({ destination: bo.kp.publicKey(), asset: usd, amount: "2" })], ana.kp);
  const moved = TransactionBuilder.buildFeeBumpTransaction(fee, "1000000", other, net.passphrase);
  moved.signatures.push(...covered.signatures);
  await refused("Moving the fee account's signature to another transaction", /txBadAuth/, () => sendAndWait(server, moved));
  const dollars = async () => (await readHoldings(bo.kp.publicKey(), [{ code: usdCode, issuer: usdIssuer, contractId: "usd" }], net)).usd ?? 0n;
  const had = await dollars();
  const once = await sendAndWait(server, covered);
  await sendAndWait(server, covered).catch(() => {});
  const gained = (await dollars()) - had;
  record("Sending a covered payment twice", gained === parseAmount("1"), `Bo gained ${unitsToDecimal(gained)}`, once.hash);
  const cy = await signIn("Cy");
  await refused("Someone outside the company", /not a member/, () => cy.post(`${base}/sponsor/setup`, { assets: [d.underlying.asset] }));

  console.log("Leaving");
  await olivia.post(`${base}/members/${ana.id}/offboard`);
  await zero("Offboarded, Ana still cashes out 30 of her last 50", await wAna.withdraw(parseAmount("30")));
  await olivia.post(`${base}/members/${ana.id}/close`);
  await refused("Once her account is closed, the company stops paying", /not a member/, async () => cover((await sign([Operation.payment({ destination: bo.kp.publicKey(), asset: usd, amount: "1" })], ana.kp)).toXDR()));
  await refused("Closed, she can't cash out the 20 she left behind", /#3602/, () => wAna.withdraw(parseAmount("20")));
  const reopened = await olivia.post<{ tx: string }>(`${base}/members/${ana.id}/reopen`);
  record("Olivia reopens her account", !!reopened.tx, "allowed again", reopened.tx);
  await zero("Reopened, Ana cashes out the 20", await wAna.withdraw(parseAmount("20")));
  record("Nothing is left behind", (await privateOf(wAna)) === 0n, `${unitsToDecimal(await privateOf(wAna))} private`);

  const left = await spareXlm(fee, net);
  const total = (await xlmOf(fee))!;
  console.log(`\nWhole run: ${unitsToDecimal(100_000_000_000n - total)} XLM in fees, ${unitsToDecimal(total - left!.spare)} XLM locked as reserve (its own 1 included).`);
  console.log(`${failed ? `${failed} step(s) FAILED` : "Every step did what it should"} in ${Math.round((Date.now() - t0) / 1000)} s.`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
