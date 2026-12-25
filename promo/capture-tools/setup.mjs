/**
 * Makes the film's own test company on Stellar testnet, the way a visitor does on /demo, then prepares the pay run
 * that is paid on camera. Everything is throwaway test money and test accounts, kept in the film's browser profile.
 *
 *   node promo/capture-tools/setup.mjs company     several minutes: accounts, a treasury, a first payment
 *   node promo/capture-tools/setup.mjs prepare     Olivia prepares the hero pay run (off camera)
 *   node promo/capture-tools/setup.mjs claim-b     Ana claims receipt B, which waits for Olivia (off camera, after X1)
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CAPTURE, openPage, sleep } from "./lib.mjs";
import { B } from "./receipts.mjs";

/** What the shots need to know about the company: its name, the hero month. Nothing secret. */
const FILE = join(CAPTURE, ".company.json");
export const company = () => (existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {});
export const remember = (more) => writeFileSync(FILE, `${JSON.stringify({ ...company(), ...more }, null, 2)}\n`);
export const OLIVIA = "Olivia (demo owner)";
export const ANA = "Ana (demo employee)";
export const AVERY = "Avery (demo auditor)";

async function makeCompany(page) {
  await page.goto("/demo");
  await page.click("button", (await page.has("button", "Continue the setup")) ? "Continue the setup" : "Set up a test company for me");
  let said = "";
  for (let tries = 0; ; ) {
    const now = await page.until(() => {
      const names = [...document.querySelectorAll("button")].map((b) => window.__film.words(b));
      const open = names.find((n) => /^Open .+ as Olivia$/.test(n));
      return { open, retry: names.includes("Retry"), step: document.body.innerText.match(/Step \d+ of \d+[^\n]*/)?.[0] ?? "" };
    });
    if (now.step && now.step !== said) console.log(new Date().toISOString(), (said = now.step));
    if (now.open) {
      const name = now.open.replace(/^Open (.+) as Olivia$/, "$1");
      remember({ name, madeAt: new Date().toISOString() });
      await page.click("button", now.open);
      await page.locate("button", `Acting as ${OLIVIA}`, { timeout: 120 });
      console.log(`Made "${name}"`);
      break;
    }
    if (now.retry) {
      console.log((await page.text()).slice(0, 1500));
      if (++tries > 5) throw new Error("The setup keeps failing");
      await sleep(8000);
      await page.click("button", "Retry");
    }
    await sleep(1500);
  }
  // Each person is offered a tour once, on their first page. Put it away before filming.
  for (const who of [ANA, AVERY, OLIVIA]) {
    await page.actAs(who);
    await page.goto("/");
    await page.ready();
    await page.tidy();
    console.log(`${who} is ready`);
  }
}

async function prepare(page) {
  await page.goto("/payroll");
  await page.ready();
  await page.actAs(OLIVIA);
  await page.goto("/payroll");
  await page.ready();
  await page.click("button", "Prepare pay run");
  await page.until(() => /Included \(1\)/.test(document.querySelector("dialog[open]")?.innerText ?? ""));
  await page.click("dialog[open] button", "Prepare pay run");
  const said = await page.until(() => document.body.innerText.match(/Prepared ([^\n:]+): 1 payslip, 250\.00 tUSDC/)?.slice(0, 2), { timeout: 120 });
  remember({ month: said[1] });
  console.log(said[0]);
}

async function claimB(page) {
  await page.goto("/expenses");
  await page.ready();
  await page.actAs(ANA);
  await page.goto("/expenses");
  await page.ready();
  await page.click("button", "New claim");
  const chosen = page.answerFileChooser(B);
  await page.click("dialog[open] input[type=file]");
  await chosen;
  await page.until(() => /Read from the receipt/.test(document.querySelector("dialog[open]").innerText));
  await page.click("dialog[open] input", "What was it for?");
  await page.type("Team lunch");
  await page.click("dialog[open] button", "Submit claim");
  const row = await page.until(() => !document.querySelector("dialog[open]") && [...document.querySelectorAll("tbody tr")].map((r) => r.innerText).find((t) => t.includes("Dunmore") && /Needs review|\bPaid\b|Rejected/.test(t)));
  console.log(row.replace(/\s+/g, " "));
  if (!/Needs review/.test(row)) throw new Error("Receipt B should wait for a person");
}

if (import.meta.main) {
  const page = await openPage();
  const step = { company: makeCompany, prepare, "claim-b": claimB }[process.argv[2]];
  if (!step) throw new Error("Say which step: company, prepare or claim-b");
  await step(page).catch(async (e) => {
    writeFileSync(join(page.home, "problem.png"), await page.picture());
    console.error(`${e.message}\nPicture: ${join(page.home, "problem.png")}\n${await page.text()}`);
    process.exit(1);
  });
  process.exit(0);
}
