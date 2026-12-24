/**
 * Employees who never hold XLM, on Stellar testnet: a company is made, two people join at the same moment, get paid,
 * invest, cash out and leave, with the company's fee account paying every network fee. Then the ways to misuse it.
 *
 *   pnpm judge:sponsor
 *
 * Runs the real API (in this process, on a throwaway database) and the same wallet code as the browser, against
 * whichever deployment the API would use. Exit code 0 only if every step did what it should.
 */
process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_DATA_KEY ??= Buffer.alloc(32, 7).toString("base64");
process.env.LEDGERLINE_AI = "off";
import { Account, Asset, Contract, FeeBumpTransaction, Keypair, Operation, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import {
  ConfidentialWallet,
  MANAGER_ROLE,
  TESTNET as net,
  chainClient,
  createWorkspaceToken,
  friendbotFund,
  generateAuditorKey,
  hasRole,
  lendSupply,
  parseAmount,
  quoteSwap,
  readHoldings,
  rpcServer,
  secretSigner,
  sendAndWait,
  spareXlm,
  submitOperations,
  swap,
  unitsToDecimal,
  type Deployments,
  type FeeSponsor,
  type SipDeployment,
} from "@ledgerline/core";
import { retry } from "./sip-lib.ts";

const { openDb } = await import("../apps/api/src/db.ts");
const { buildApp } = await import("../apps/api/src/app.ts");
const { sep53Digest } = await import("../apps/api/src/auth.ts");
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
  const ask = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await app.request(path, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json()) as T & { error?: string };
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
  const [a, b, o] = await Promise.all([setUp(ana, wAna), setUp(bo, wBo), wOlivia.ensureTrustline().then(async () => void (await setUp(olivia, wOlivia)))]);
  void o;
  const zero = async (step: string, tx?: string | null) => {
    const left = await Promise.all([ana, bo].map((p) => xlmOf(p.kp.publicKey())));
    record(step, left.every((x) => x === 0n), `Ana holds ${left[0]} and Bo ${left[1]} stroops of XLM`, tx);
  };
  await zero("Ana's account opened and her private balance registered", a.tx);
  await zero("Bo's too, at the same time", b.opened);
  const fee = (await olivia.get<{ sponsor: { address: string } }>(`${base}/sponsor`)).sponsor.address;
  record("The fee account has no power over the company's token", !(await hasRole(chainClient(d, made.token), made.policy, fee, MANAGER_ROLE)), "not an allowlist manager");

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
  const sent = await submitOperations(wAna.signer, [Operation.payment({ destination: bo.kp.publicKey(), asset: usd, amount: "20" })], net);
  await zero("Ana sends 20 of it to Bo", sent.hash);
  const sip = await ana.get<{ enabled: boolean } & Pick<SipDeployment, "venue" | "feeds" | "underlying" | "assets"> & { lend: SipDeployment["lend"] | null }>("/api/sip/config");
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
  } else console.log("  - investing skipped: not set up for this deployment");
  console.log(`    fees for these: ${unitsToDecimal(before - (await xlmOf(fee))!)} XLM`);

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
  const last = await wAna.withdraw(parseAmount("50"));
  await zero("Offboarded, Ana still cashes out her last 50", last);
  await olivia.post(`${base}/members/${ana.id}/close`);
  await refused("Once her account is closed, the company stops paying", /not a member/, async () => cover((await sign([Operation.payment({ destination: bo.kp.publicKey(), asset: usd, amount: "1" })], ana.kp)).toXDR()));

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
