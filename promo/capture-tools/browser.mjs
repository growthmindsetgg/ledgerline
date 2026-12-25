/**
 * The film's own headless, muted Chrome. Its profile folder is kept, so the test company's people stay signed in.
 *
 *   node promo/capture-tools/browser.mjs start [folder]     folder defaults to the last one used, else the temp folder
 *   node promo/capture-tools/browser.mjs stop
 *   node promo/capture-tools/browser.mjs status
 *   node promo/capture-tools/browser.mjs look <route or -> <file.png>     - takes the page as it is
 */
import { writeFileSync } from "node:fs";
import { browserState, openPage, sleep, startBrowser, stopBrowser } from "./lib.mjs";

const [command, a, b] = process.argv.slice(2);
if (command === "start") {
  const s = await startBrowser(a);
  console.log(`Chrome ${s.pid} on port ${s.port}, profile in ${s.home}`);
} else if (command === "stop") {
  console.log((await stopBrowser()) ? "Closed." : "It was not running.");
} else if (command === "look") {
  const page = await openPage();
  if (a !== "-") await page.goto(a);
  await page.ready({ timeout: 40 }).catch((e) => console.log(e.message));
  await sleep(300);
  const started = Date.now();
  writeFileSync(b, await page.picture());
  console.log(`${b} (picture took ${Date.now() - started} ms)\n`);
  console.log(await page.text());
  page.close();
} else console.log((await browserState()) ?? "Never started.");
process.exit(0);
