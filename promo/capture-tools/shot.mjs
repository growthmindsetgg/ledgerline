/**
 * Films the storyboard's shots of the local app, one command each:
 *
 *   node promo/capture-tools/shot.mjs P1
 *
 * The order matters, because balances change: P1, P2 (with P3), E1, E2, X1 (with X2), setup.mjs claim-b, X3,
 * A1 (with A2), I1, I2, I3. Chrome must be running (browser.mjs start) and the company ready (setup.mjs).
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Film, LEAD, openPage, sleep } from "./lib.mjs";
import { A } from "./receipts.mjs";
import { ANA, AVERY, OLIVIA, company, remember } from "./setup.mjs";

/** Opens a page as one person of the company, loaded and with nothing covering it. */
async function open(page, person, route) {
  await page.goto(route);
  await page.ready();
  await page.actAs(person);
  await page.goto(route);
  await page.ready();
  await page.tidy();
  await page.ready();
}
/** Ana's Overview once the hero pay has arrived, on top and linked to that very payment. Throws if a figure is not the one the film says. */
async function anasPay(page) {
  await open(page, ANA, "/");
  const { month, hash } = company();
  const shown = () => page.eval(() => {
    const row = document.querySelector('section[aria-labelledby="history-title"] li');
    return {
      balance: document.querySelector('section[aria-labelledby="balance-title"]')?.innerText ?? "",
      top: row?.innerText ?? "",
      payment: row?.querySelector("a")?.href ?? "",
    };
  });
  let now;
  for (let i = 0; i < 40; i++, await sleep(1500)) {
    now = await shown();
    if (/\b500\s*\.00/.test(now.balance) && now.top.includes(month) && /\b250\.00/.test(now.top) && now.payment.endsWith(hash)) return;
  }
  throw new Error(`Ana's page does not show the hero pay as expected: ${JSON.stringify(now)}`);
}
/** The testnet's two public servers, which the app asks directly. */
const NETWORK = "https://*-testnet.stellar.org/*";
const rolling = [];
/** Rolls the camera. */
async function film(page, shot, person, route) {
  const f = new Film(page, shot, { person, route, company: company().name });
  rolling.push(f);
  await f.begin();
  return f;
}

const SHOTS = {
  /** Olivia's prepared pay run; she presses "Pay 1 person" and the sheet opens. Pays nothing: P2 does. */
  async P1(page) {
    await open(page, OLIVIA, "/payroll");
    const f = await film(page, "P1", OLIVIA, "/payroll");
    await f.hold(4);
    f.state("prepared");
    await f.click("button", "Pay 1 person");
    f.start();
    const read = () => !/Checking…/.test(document.querySelector("dialog[open]")?.innerText ?? "Checking…");
    await f.settle(read);
    await f.wait(read);
    f.cut("The sheet reads the treasury's balance");
    await f.settle();
    await f.hold(2);
    f.state("sheet");
    await f.end();
    await page.click("dialog[open] button", "Cancel");
    return [f];
  },

  /** Olivia pays the run, and the page turns to Paid. This is the hero payment: it can happen once per run, so P2 and P3 are one take. */
  async P2(page) {
    await open(page, OLIVIA, "/payroll");
    await page.click("button", "Pay 1 person");
    await page.ready();
    const p2 = await film(page, "P2", OLIVIA, "/payroll");
    await p2.hold(4);
    p2.state("sheet");
    await p2.click("dialog[open] button", "Pay 250.00 tUSDC");
    p2.start();
    await p2.settle();
    await p2.loop(3);
    p2.state("paying");

    await page.park();
    const f = await film(page, "P3", OLIVIA, "/payroll");
    f.carryFrom(p2);
    const outcome = () => {
      const row = [...document.querySelectorAll("tbody tr")].find((r) => r.innerText.includes("Ana (demo employee)"));
      if (/\bPaid\b/.test(row?.innerText ?? "")) return "paid";
      const ready = (words) => { const b = window.__film.find("button", words); return b && !b.disabled; };
      return ready("Record again") ? "record" : ready("Pay 1 person") ? "stopped" : null;
    };
    await f.loop(1, { until: outcome });
    for (let now; now !== "paid"; ) {
      now = await f.wait(outcome, { timeout: 400, label: "the payment" });
      if (now === "stopped") throw new Error("The payment stopped. The page says why.");
      if (now === "record") {
        // The payment is on the network but the app could not write it down yet: do what its notice says.
        console.log("Paid, but not recorded at first. Pressed Record again.");
        await page.click("button", "Record again");
        await page.park();
        await sleep(1500);
      }
    }
    f.cut("The payment is proved, sent and checked on the network");
    await f.mark("paid", "tbody span", "Paid");
    await f.settle();
    await f.hold(5);
    f.state("paid");
    await f.box("payslipRow", "tbody tr", "Ana (demo employee)");
    await f.box("payslipStatus", "tbody span", "Paid");
    await f.box("runCard", 'section[aria-labelledby="run-title"]');
    await f.box("payslips", 'section[aria-labelledby="slips-title"]');
    remember({ hash: await page.eval(() => window.__film.find("tbody a", "View").href.split("/").pop()) });
    await f.end();
    return [p2, f];
  },

  /** The pay is in Ana's own balance. */
  async E1(page) {
    await anasPay(page);
    const f = await film(page, "E1", ANA, "/");
    await f.hold(7);
    f.state("balance");
    await f.box("myBalance", 'section[aria-labelledby="balance-title"]');
    await f.box("heroPay", 'section[aria-labelledby="history-title"] li');
    await f.end();
    return [f];
  },

  /** The same page: the pay on top of "Paid to you". The whole page fits, so there is nothing to scroll. */
  async E2(page) {
    await anasPay(page);
    const f = await film(page, "E2", ANA, "/");
    await f.hold(7);
    f.state("paid-to-you");
    await f.box("paidToYou", 'section[aria-labelledby="history-title"]');
    await f.box("heroPay", 'section[aria-labelledby="history-title"] li');
    await f.end();
    return [f];
  },

  /** Ana claims receipt A and it is paid by itself. A receipt can be claimed once, so X1 and X2 are one take. */
  async X1(page) {
    await open(page, ANA, "/expenses");
    await page.click("button", "New claim");
    await page.park();
    await page.ready();
    const x1 = await film(page, "X1", ANA, "/expenses");
    await x1.hold(2.5);
    x1.state("empty");
    let send = await page.holdBack("*/expenses/extract");
    const chosen = page.answerFileChooser(A);
    await x1.click("dialog[open] input[type=file]", null, { label: "Choose the receipt", dx: 50 });
    await chosen;
    await x1.wait(() => /Reading the receipt…/.test(document.querySelector("dialog[open]").innerText));
    await x1.settle();
    await x1.hold(0.8);
    x1.state("reading");
    x1.start();
    await send();
    await x1.wait(() => /Read from the receipt/.test(document.querySelector("dialog[open]").innerText));
    x1.cut("The receipt is read. (The request was kept back until the waiting line had been filmed.)");
    await x1.mark("filled", "dialog[open] input", "Vendor");
    const filled = x1.t;
    await x1.settle();
    await x1.holdUntil(filled + 0.6 - LEAD);
    x1.state("filled");
    await x1.click("dialog[open] input", "What was it for?");
    await x1.type("Team lunch", "What was it for?");
    await x1.holdUntil(filled + 3.2 - LEAD);
    x1.state("typed");
    await x1.box("vendor", "dialog[open] input", "Vendor");
    await x1.box("amount", "dialog[open] input", "Amount (tUSDC)");
    await x1.box("category", "dialog[open] select", "Category");
    await x1.box("paidAutomatically", "dialog[open] :is(p, span)", "Paid automatically");
    await x1.box("submit", "dialog[open] button", "Submit claim");
    send = await page.holdBack("*/expenses");
    await x1.click("dialog[open] button", "Submit claim");
    await x1.loop(1.5);
    x1.state("sending");
    x1.start();
    await send();

    const f = await film(page, "X2", ANA, "/expenses");
    f.carryFrom(x1);
    const row = () => page.eval(() => document.querySelector("tbody tr")?.innerText ?? "");
    await f.wait(() => !document.querySelector("dialog[open]") && /Fennimore/.test(document.querySelector("tbody tr")?.innerText ?? ""), { every: 40 });
    const news = await page.holdBack("*/pulse");
    await page.park();
    await f.settle();
    await f.hold(2.5);
    f.state("paying");
    console.log(`Before it is paid: ${(await row()).replace(/\s+/g, " ")}`);
    await news();
    const now = await f.wait(() => document.querySelector("tbody tr").innerText.match(/\b(Paid|Needs review|Rejected)\b/)?.[0], { timeout: 400, label: "the automatic payment" });
    if (now !== "Paid") throw new Error(`The claim was not paid by itself: ${await row()}`);
    await sleep(800); // whatever else the news changes on the page arrives before the clock moves again
    f.cut("The claim is approved by the rules, paid and checked on the network");
    await f.mark("paid", "tbody tr span", "Paid");
    await f.settle();
    await f.hold(5);
    f.state("paid");
    await f.box("claimRow", "tbody tr");
    await f.box("claimAmount", "tbody td", "37.80");
    await f.box("claimStatus", "tbody tr span", "Paid");
    await f.end();
    return [x1, f];
  },

  /** Olivia opens the claim that waits for her, and leaves it as it is. */
  async X3(page) {
    await open(page, OLIVIA, "/expenses");
    await page.locate("tbody tr", "Dunmore Burger Bar");
    const f = await film(page, "X3", OLIVIA, "/expenses");
    await f.hold(3.5);
    f.state("waiting");
    await f.box("closedRow", "tbody tr", "Dunmore Burger Bar");
    await f.box("review", "tbody button", "Review");
    await f.click("tbody button", "Details for Dunmore Burger Bar", { label: "Dunmore Burger Bar" });
    await f.mark("open", "tbody button", "Details for Dunmore Burger Bar");
    await f.settle();
    await page.park();
    await f.hold(6);
    f.state("open");
    await f.box("reviewRow", "tbody tr", "Dunmore Burger Bar");
    await f.box("failedCheck", "tbody li");
    await f.box("approve", "tbody button", "Approve and pay");
    await f.box("reject", "tbody button", "Reject");
    await f.end();
    return [f];
  },

  /** Avery opens the payments with the auditor key. This only reads, so it can be filmed again. A2 is the end of the same take. */
  async A1(page) {
    const { hash, month } = company();
    const payments = 'section[aria-labelledby="onchain-title"]';
    const hero = `${payments} tbody tr:has(a[href$="${hash}"])`;
    await open(page, AVERY, "/audit");
    const f = await film(page, "A1", AVERY, "/audit");
    await f.hold(2.7);
    f.state("before");
    const send = await page.holdBack(NETWORK);
    await f.click("button", "Show amounts");
    f.start();
    await f.loop(4, { turn: 4 }); // Nothing repeated: the placeholder rows shimmer in turns of 1.4 s.
    f.state("decrypting");
    await send();
    await page.park();
    await f.wait((rows) => !!document.querySelector(rows), { args: [`${payments} tbody tr`], label: "the opened payments" });
    await sleep(800);
    // The notice repeats what the table says, and its top edge would stand in the film's picture.
    await page.click("button", "Dismiss");
    await page.park();
    await f.wait(() => !document.querySelector(".toast-in"), { label: "the notice to be gone" });
    f.cut("The payments are read from the network, opened and compared, and the notice about it is closed. (The request was kept back until the waiting line had been filmed.)");
    await f.mark("opened", hero);
    const opened = f.t;
    await f.settle();
    await f.hold(7);
    f.state("opened");
    await f.box("payments", payments);
    await f.box("heroRow", hero);
    await f.box("heroMatch", `${hero} span`, "Matches");
    await f.box("heroAmount", `${hero} td`, "250.00");
    const row = await page.eval((s) => document.querySelector(s).innerText.replace(/\s+/g, " "), hero);
    if (!row.includes(ANA) || !row.includes(`Payroll ${month}`) || !/\b250\.00\b/.test(row) || !/\bMatches\b/.test(row)) throw new Error(`The hero payment does not read as it should: ${row}`);
    remember({ amount: "250.00" });
    await f.end();
    const a2 = f.part("A2", opened - 1);
    a2.state("opened");
    return [f, a2];
  },

  /** Ana moves 50 of her pay to her public balance. The sheet says what that shows. */
  async I1(page) {
    await open(page, ANA, "/");
    await page.click("button", "Withdraw");
    await page.park();
    await page.until(() => !!document.activeElement?.matches("dialog[open] input"));
    await page.ready();
    const f = await film(page, "I1", ANA, "/");
    await f.hold(0.3);
    f.state("empty");
    await f.type("50", "Amount");
    await f.holdUntil(6.2);
    f.state("typed");
    await f.box("sheet", "dialog[open] > div");
    await f.box("amountField", "dialog[open] input");
    await f.box("becomesPublic", 'dialog[open] p', "becomes public");
    await f.box("withdraw", "dialog[open] button", "Withdraw");
    const send = await page.holdBack(NETWORK);
    await f.click("dialog[open] button", "Withdraw");
    f.start();
    await f.loop(1.8);
    f.state("working");
    await send();
    await page.park();
    const said = await f.wait(() => {
      const sheet = document.querySelector("dialog[open]");
      return sheet ? sheet.querySelector('[role="alert"]')?.innerText : "done";
    }, { timeout: 400, label: "the withdrawal" });
    if (said !== "done") throw new Error(`The withdrawal stopped: ${said}`);
    await sleep(800);
    f.cut("The withdrawal is proved, sent and checked on the network");
    await f.mark("withdrawn", ".toast-in");
    await f.settle();
    await f.hold(3);
    f.state("withdrawn");
    await f.end();
    return [f];
  },

  /** What there is to invest in. The page scrolls until the whole table of test assets is on screen. */
  async I2(page) {
    await open(page, ANA, "/invest");
    const table = 'section[aria-labelledby="by-asset-title"]';
    const f = await film(page, "I2", ANA, "/invest");
    await f.mark("top", "h1", "Invest");
    await f.box("assetsAtTop", table);
    await f.hold(5);
    f.state("top");
    // Down until only the table is left: the cards above it name a yearly rate, which this film doesn't show.
    await f.scroll(await page.eval((s) => {
      const p = document.getElementById("panel");
      const above = document.querySelector(s).getBoundingClientRect().top - p.getBoundingClientRect().top - 80;
      return Math.min(p.scrollHeight - p.clientHeight, p.scrollTop + Math.max(0, above));
    }, table));
    await f.mark("table", table);
    await f.hold(5);
    f.state("table");
    await f.box("assetsTable", table);
    await f.end();
    return [f];
  },

  /** Ana buys 20 dollars of the made-up company's test stock with her public balance (I1 put it there). */
  async I3(page) {
    const asset = "Test stock (made-up company)";
    await open(page, ANA, "/invest");
    const heldBefore = await page.eval((asset) => [...document.querySelectorAll("tbody tr")].find((r) => r.innerText.includes(asset)).cells[2].innerText, asset);
    await page.click("button", "Buy");
    await page.park();
    await page.until(() => !!document.activeElement?.matches("dialog[open] select"));
    await page.ready();
    const f = await film(page, "I3", ANA, "/invest");
    await f.hold(1.2);
    f.state("empty");
    const chosen = () => page.eval(() => document.querySelector("dialog[open] select").selectedOptions[0].innerText.trim());
    for (let i = 0; i < 5 && (await chosen()) !== asset; i++) {
      if (i) await f.hold(0.4);
      await page.tap("ArrowDown", 40);
    }
    if ((await chosen()) !== asset) throw new Error(`Could not choose ${asset}: ${await chosen()}`);
    await f.mark("asset", "dialog[open] select");
    await f.hold(1);
    let send = await page.holdBack(NETWORK);
    await f.click("dialog[open] input", "Spend (tUSDC)");
    await f.type("20", "Spend (tUSDC)");
    f.start();
    await f.hold(0.6);
    f.state("getting-a-price");
    await send();
    await f.wait(() => { const b = window.__film.find("dialog[open] button", "Buy test stock"); return !!b && !b.disabled; }, { timeout: 60, label: "the price" });
    f.cut("The price is read from the pool. (The request was kept back until the waiting line had been filmed.)");
    await f.mark("price", "dialog[open] dl");
    await f.settle();
    await f.hold(3.2);
    f.state("typed");
    await f.box("sheet", "dialog[open] > div");
    await f.box("asset", "dialog[open] select");
    await f.box("spend", "dialog[open] input", "Spend (tUSDC)");
    await f.box("buy", "dialog[open] button", "Buy test stock");
    send = await page.holdBack(NETWORK);
    await f.click("dialog[open] button", "Buy test stock", { label: "Buy" });
    f.start();
    await f.loop(1.8);
    f.state("buying");
    await send();
    await page.park();
    const said = await f.wait((asset, before) => {
      const wrong = document.querySelector('dialog[open] [role="alert"]')?.innerText;
      if (wrong) return wrong;
      const toast = document.querySelector(".toast-in")?.innerText ?? "";
      const held = [...document.querySelectorAll("tbody tr")].find((r) => r.innerText.includes(asset))?.cells[2].innerText ?? "";
      return !document.querySelector("dialog[open]") && toast.startsWith("Bought") && /\d/.test(held) && held !== before ? toast : null;
    }, { args: [asset, heldBefore], timeout: 400, label: "the trade" });
    if (!said.startsWith("Bought")) throw new Error(`The trade stopped: ${said}`);
    console.log(said.replace(/\s+/g, " "));
    // To the end of the page, where the notice doesn't cover a title or a line by half.
    await page.eval(() => { const p = document.getElementById("panel"); p.scrollTop = p.scrollHeight; });
    await sleep(800);
    f.cut("The asset is added to Ana's account, and the trade is signed, sent and checked on the network");
    await f.mark("toast", ".toast-in");
    await f.settle();
    await f.hold(4);
    f.state("toast");
    await f.box("toast", ".toast-in");
    await f.end();
    return [f];
  },
};

const page = await openPage();
const shot = SHOTS[process.argv[2]];
if (!shot) throw new Error(`Say which shot: ${Object.keys(SHOTS).join(", ")}`);
try {
  for (const f of await shot(page)) {
    const j = await f.save();
    console.log(`${j.file}: ${j.duration} s, ${j.frames} frames, ${f.pictures.length} pictures`);
    for (const e of j.events) console.log(`  ${e.t.toFixed(2)}  ${e.kind}  ${e.label}${e.x === null ? "" : `  (${e.x}, ${e.y})`}`);
    for (const c of j.cuts) console.log(`  cut at ${c.t}: ${c.cutSeconds} s of ${c.realSeconds} s. ${c.what}`);
    for (const s of j.states) console.log(`  ${s.png}`);
  }
  process.exit(0);
} catch (e) {
  for (const f of rolling) f.keep();
  writeFileSync(join(page.home, "problem.png"), await page.picture().catch(() => ""));
  console.error(`${e.stack}\nPicture: ${join(page.home, "problem.png")}\n${await page.text().catch(() => "")}`);
  process.exit(1);
}
