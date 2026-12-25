/**
 * Writes promo/capture/hero.json: the one 250-dollar pay from Olivia to Ana, as the public testnet records it.
 *
 *   node promo/capture-tools/hero.mjs
 *
 * Horizon and the RPC must agree on it. The explorer's page is kept as a picture, as evidence only: it is not for the
 * film. The public record holds no amount, so `amount` is what the auditor's key opened in shot A1. It is there to check
 * the shots against.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { CAPTURE, openPage, sleep } from "./lib.mjs";
import { company } from "./setup.mjs";

const { xdr, Address } = createRequire(new URL("../../package.json", import.meta.url))("@stellar/stellar-sdk");
const { hash, month, amount } = company();
if (!hash || !amount) throw new Error("Film P2 and A1 first");
const check = (ok, what) => {
  if (!ok) throw new Error(what);
};

async function ask(url, body) {
  const r = await fetch(url, body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  check(r.ok, `${url} answered ${r.status}`);
  return r.json();
}
/** Who paid whom, read from the signed transaction itself. */
function parties(envelope) {
  const call = xdr.TransactionEnvelope.fromXDR(envelope, "base64").v1().tx().operations()[0].body().invokeHostFunctionOp().hostFunction().invokeContract();
  check(call.functionName().toString() === "confidential_transfer", `This is not a private payment: ${call.functionName()}`);
  return call.args().slice(0, 2).map((a) => Address.fromScVal(a).toString());
}

const horizon = await ask(`https://horizon-testnet.stellar.org/transactions/${hash}`);
const { result: rpc } = await ask("https://soroban-testnet.stellar.org", { jsonrpc: "2.0", id: 1, method: "getTransaction", params: { hash } });
check(horizon.hash === hash && horizon.successful && rpc.status === "SUCCESS", "The payment did not succeed");
check(Date.parse(horizon.created_at) === Number(rpc.createdAt) * 1000, `Two times for one payment: ${horizon.created_at} and ${rpc.createdAt}`);
const [from, to] = parties(horizon.envelope_xdr);
check(parties(rpc.envelopeXdr).join() === [from, to].join(), "Horizon and the RPC name different people");

const hero = { hash, from, to, timeUtc: horizon.created_at, month, amount };
writeFileSync(join(CAPTURE, "hero.json"), `${JSON.stringify(hero, null, 2)}\n`);
console.log(hero);

const page = await openPage();
await page.goto(`https://stellar.expert/explorer/testnet/tx/${hash}`);
const short = (s) => `${s.slice(0, 4)}…${s.slice(-4)}`;
const words = await page.until((from, to) => {
  const t = document.body.innerText;
  return t.includes(from) && t.includes(to) && t;
}, { args: [short(from), short(to)], label: "the explorer's page" });
await sleep(2500);
mkdirSync(join(CAPTURE, "evidence"), { recursive: true });
const png = join(CAPTURE, "evidence", "hero-transaction.png");
writeFileSync(png, await page.picture());
console.log(`${png}\n\n${words}`);
process.exit(0);
