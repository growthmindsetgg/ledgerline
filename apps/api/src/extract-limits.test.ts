/**
 * What one receipt may cost: time on the server's only thread, memory, and AI tokens. The slow cases took 5 seconds to
 * minutes before there were limits, so the time limits here are wide and hold on a slow PC too.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";

process.env.LEDGERLINE_DB = ":memory:";
process.env.LEDGERLINE_AI = "off";
process.env.ANTHROPIC_API_KEY = "made-up-for-this-test";
const { extractReceipt, extractWithRules, reconcile, setExtractionClient } = await import("./extract.ts");
const { aiMeter, tokensUsed } = await import("./ai-usage.ts");
const { openDb } = await import("./db.ts");
const { readPdf } = await import("./pdf-thread.ts");

const TODAY = "2026-12-20";
const SOON = 3_000;
const read = (text: string) => {
  const t0 = performance.now();
  const x = extractWithRules(text, [], TODAY);
  return { x, ms: performance.now() - t0 };
};
const cents = (i: number) => String(i % 100).padStart(2, "0");
const many = (n: number, line: (i: number) => string) => Array.from({ length: n }, (_, i) => line(i)).join("\n");

// ----- pasted text ------------------------------------------------------------------

test("a pasted receipt with many totals, taxes or discounts is read at once, and past the limit a person looks", () => {
  const reader = (n: number) => `Corner Cafe\nDate 2026-12-20\n${many(n, (i) => `tax ${(i * 7 + 1) % 97}.${cents(i * 13)}`)}\n${many(n, (i) => `total ${100 + i}.${cents(i * 3)}`)}`;
  for (const n of [80, 120]) {
    const { x, ms } = read(reader(n));
    assert.ok(ms < SOON, `${n} totals and ${n} taxes took ${ms} ms`);
    assert.ok(x.risk?.totalsIssue, "totals that contradict each other go to a person");
  }
  for (const text of [reader(860), `Fern Cafe\n2026-12-18\n${many(1700, (i) => (i % 2 ? `total ${i}.${10 + (i % 90)}` : `discount ${i}.${10 + (i % 77)}`))}`]) {
    const { x, ms } = read(text.slice(0, 19_990));
    assert.ok(ms < SOON, `took ${ms} ms`);
    assert.equal(x.risk?.totalsIssue, "there are too many amounts on the receipt to check them all");
  }
});

test("a long honest hotel bill is still added up", () => {
  const nights = 60;
  const bill = (total: number) => reconcile({ items: Array<number>(nights).fill(10_000), subtotal: null, taxes: Array.from({ length: nights }, (_, i) => 700 + i), tips: [], total, otherTotals: [] });
  const right = nights * 10_000 + nights * 700 + (nights * (nights - 1)) / 2;
  assert.equal(bill(right), null);
  assert.match(bill(right + 999_999)!, /but the total says/);
});

test("one very long line can't keep the reader busy, and a person looks at it", () => {
  for (const [name, line] of [
    ["blanks after a word", `no${" ".repeat(19_900)}x`],
    ["open brackets on a total", `total ${"(x".repeat(9_900)} 1.00`],
    ["dashes after a quote", `quote${"-".repeat(6_000)}devis${"1".repeat(39)}${"/".repeat(6_000)}_`],
  ] as const) {
    const { x, ms } = read(`Fern Cafe\n${line}`);
    assert.ok(ms < SOON, `${name}: ${ms} ms`);
    // A run of blanks is cut short and loses nothing. The others are not read to their end.
    if (!line.includes("  ")) assert.match(x.risk?.doubt ?? "", /a line on the receipt is too long to read in full/, name);
  }
  assert.equal(read(`Fern Cafe\n2026-12-14\nTea${" ".repeat(300)}3.00\nCake 7.00\nTotal 10.00`).x.risk?.doubt ?? null, null, "wide gaps between columns are no doubt");
});

// ----- PDFs -------------------------------------------------------------------------

const REAL = "0 g BT /F1 10 Tf 48 740 Td (Fern Cafe) Tj 0 -14 Td (2026-12-14) Tj 0 -14 Td (Tea 3.00) Tj 0 -14 Td (Cake 7.00) Tj 0 -14 Td (Total 10.00) Tj ET\n";
/** A one-page PDF that draws `ops`, packed. `forms` are parts it can draw by name: each one gets the next one as /X. */
function pdf(ops: string, forms: string[] = []): Buffer {
  const res = (next: number) => `/Resources << /Font << /F1 4 0 R >> ${next < 6 + forms.length ? `/XObject << /X ${next} 0 R >>` : ""} >>`;
  const stream = (dict: string, data: string) => {
    const packed = deflateSync(Buffer.from(data, "latin1"), { level: 9 });
    return Buffer.concat([Buffer.from(`<< ${dict} /Filter /FlateDecode /Length ${packed.length} >>\nstream\n`), packed, Buffer.from("\nendstream")]);
  };
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ${res(6)} /Contents 5 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    stream("", ops),
    ...forms.map((f, i) => stream(`/Type /XObject /Subtype /Form /BBox [0 0 612 792] ${res(7 + i)}`, f)),
  ];
  let out = Buffer.from("%PDF-1.4\n");
  const at: number[] = [];
  objects.forEach((o, i) => {
    at.push(out.length);
    out = Buffer.concat([out, Buffer.from(`${i + 1} 0 obj\n`), Buffer.from(o), Buffer.from("\nendobj\n")]);
  });
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
  return Buffer.concat([out, Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${out.length}\n%%EOF\n`)]);
}
const upload = (bytes: Buffer) => ({ bytes, mime: "application/pdf", name: "receipt.pdf" });
/** Forms that draw each other four times, ten deep: a million drawings out of one kilobyte. */
const bomb = pdf(`${REAL}/X Do`, Array.from({ length: 10 }, (_, i) => (i < 9 ? "/X Do ".repeat(4) : "BT /F1 1 Tf 0 0 Td (x) Tj ET")));
const whiteLines = (n: number, text: (i: number) => string) => `${REAL}1 1 1 rg BT /F1 6 Tf 20 600 Td\n${many(n, (i) => `(${text(i)}) Tj 0 -2 Td`)}\nET`;

/** Runs `work` and gives the longest time the server could not have answered anybody else meanwhile. */
async function longestPause<T>(work: () => Promise<T>): Promise<{ result: T; pause: number }> {
  let last = performance.now();
  let pause = 0;
  const tick = () => {
    pause = Math.max(pause, performance.now() - last);
    last = performance.now();
  };
  const timer = setInterval(tick, 10);
  try {
    const result = await work();
    tick();
    return { result, pause };
  } finally {
    clearInterval(timer);
  }
}

test("a small PDF with many hidden lines doesn't stop the server, and a person looks at it", async () => {
  const long = "a".repeat(900);
  const grey = `${REAL}BT /F1 6 Tf 20 780 Td 0 g\n${many(12, () => `(${"a".repeat(1900)}) Tj 0 -8 Td`)}\n1 1 1 rg\n`;
  for (const lines of [100, 300]) {
    const bytes = pdf(`${grey}${many(lines, () => `(${long}b) Tj 0 -2 Td`)}\nET`);
    assert.ok(bytes.length < 3_000, "it is a small file");
    const { result, pause } = await longestPause(() => extractReceipt(upload(bytes), undefined, { ai: false }));
    assert.ok(pause < SOON, `${lines} lines: nobody was answered for ${pause} ms`);
    assert.ok(result.risk?.doubt, `${lines} lines: goes to a person`);
  }
});

test("more hidden text than is looked through is a doubt, never a clean reading", async () => {
  const x = await extractReceipt(upload(pdf(whiteLines(250, (i) => `note ${i}`))), undefined, { ai: false });
  assert.match(x.risk?.doubt ?? "", /too much text that can't be seen on the page/);
  assert.equal(x.receiptFile, true);
  assert.equal(x.amount, null);
  const few = await extractReceipt(upload(pdf(whiteLines(1, () => "Consulting 90.00 on top"))), undefined, { ai: false });
  assert.match(few.risk?.doubt ?? "", /can't be seen on the page: "Consulting/);
  assert.equal(few.amount, "10.00");
});

test("a text layer that was cut stays too long when its hidden part is taken out", async () => {
  const seen = many(60, (i) => `(${`${i} `.padEnd(200, "tea ")}) Tj 0 -6 Td`);
  const x = await readPdf(pdf(`BT /F1 5 Tf 20 780 Td 0 g\n${seen}\n1 1 1 rg (${"hidden ".repeat(20)}) Tj 0 g 0 -6 Td\n${seen}\nET`));
  assert.ok(x.unseen.length > 0);
  assert.equal(x.doubt, "the receipt is too long to read in full");
});

test("a PDF that takes too long is given up on, the server goes on, and the next PDF is read", async () => {
  const { result, pause } = await longestPause(() => readPdf(bomb, "", { ms: 1_000 }));
  assert.deepEqual(result, { opened: true, text: null, unseen: [], doubt: "the PDF takes too long or too much memory to read" });
  assert.ok(pause < SOON, `nobody was answered for ${pause} ms`);
  const x = await extractReceipt(upload(pdf(REAL)), undefined, { ai: false });
  assert.deepEqual([x.vendor, x.amount, x.date, x.risk?.doubt ?? null, x.risk?.totalsIssue], ["Fern Cafe", "10.00", "2026-12-14", null, null]);
});

test("a PDF that takes too much memory is given up on", async () => {
  // A limit of no memory at all: any file is over it, whatever this PC does meanwhile.
  assert.match((await readPdf(bomb, "", { ms: 60_000, bytes: -(1024 ** 4) })).doubt ?? "", /too much memory/);
});

test("one account's slow PDFs don't hold up another account's PDF", async () => {
  const order: string[] = [];
  const slow = Array.from({ length: 3 }, () => readPdf(bomb, undefined, { ms: 500 }).then(() => order.push("slow")));
  const honest = extractReceipt(upload(pdf(REAL)), undefined, { ai: false, by: "usr_honest" }).then((x) => (order.push("honest"), x));
  // The invoice check reads its PDFs one after the other, so each one is asked for only when the last is there.
  const check = (async () => {
    for (let i = 0; i < 2; i++) await readPdf(pdf(REAL), "usr_owner"), order.push("check");
  })();
  const x = await honest;
  await Promise.all([...slow, check]);
  assert.deepEqual([x.amount, x.risk?.doubt ?? null], ["10.00", null]);
  assert.deepEqual(order.slice(-2), ["slow", "slow"], `at most the PDF that was already being read comes first: ${order.join(", ")}`);
});

test("a PDF that waited too long is not blamed for it", async () => {
  const slow = readPdf(bomb, "usr_slow", { ms: 1_000 });
  const x = await readPdf(pdf(REAL), "usr_honest", { waitMs: 100 });
  assert.match(x.doubt ?? "", /the server was busy with other PDFs and didn't open this one/);
  assert.match((await slow).doubt ?? "", /takes too long/);
  assert.equal((await readPdf(pdf(REAL), "usr_honest")).doubt, null, "uploaded again, it is read");
});

// ----- AI budget --------------------------------------------------------------------

const RECEIPT = "Fern Cafe\n2026-12-14\nTea 3.00\nCake 7.00\nTotal 10.00";
interface Row {
  outcome: string;
  tokens: number;
}
const rowsOf = (db: ReturnType<typeof openDb>, ws: string) => db.prepare("SELECT outcome, input_tokens + output_tokens AS tokens FROM ai_usage WHERE workspace_id = ? ORDER BY id").all(ws) as unknown as Row[];

/** The real Claude library, with `answer` in place of the network. */
async function withClaude(cap: number, answer: (body: string) => object | Promise<object>, run: () => Promise<void>): Promise<void> {
  const realFetch = globalThis.fetch;
  const before = process.env.AI_DAILY_TOKEN_CAP;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => new Response(JSON.stringify(await answer(String(init?.body))), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  process.env.LEDGERLINE_AI = "on";
  process.env.AI_DAILY_TOKEN_CAP = String(cap);
  setExtractionClient(null); // a new client: it keeps the fetch it was made with
  try {
    await run();
  } finally {
    globalThis.fetch = realFetch;
    process.env.LEDGERLINE_AI = "off";
    if (before === undefined) delete process.env.AI_DAILY_TOKEN_CAP;
    else process.env.AI_DAILY_TOKEN_CAP = before;
    setExtractionClient(null);
  }
}
const cutShort = { id: "msg_test", type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: '{"vendor":"Fern Cafe","amount":"10' }], stop_reason: "max_tokens", stop_sequence: null, usage: { input_tokens: 6000, output_tokens: 2048 } };

test("an AI answer that is cut short counts its tokens, so the daily budget runs out", async () => {
  const db = openDb(":memory:");
  let calls = 0;
  await withClaude(1_000, () => (calls++, cutShort), async () => {
    for (let i = 0; i < 3; i++) {
      const x = await extractReceipt(null, RECEIPT, { meter: aiMeter(db, "ws_cut") });
      assert.deepEqual([x.source, x.amount], ["rules", "10.00"], "the rules read it instead");
    }
  });
  assert.equal(calls, 1);
  assert.deepEqual(rowsOf(db, "ws_cut").map((r) => [r.outcome, r.tokens]), [["error", 8048], ["fallback", 0], ["fallback", 0]]);
});

test("receipts sent at the same moment don't all pass the daily check", async () => {
  const db = openDb(":memory:");
  let calls = 0;
  await withClaude(1_000, async () => (calls++, await new Promise((r) => setTimeout(r, 50)), cutShort), async () => {
    await Promise.all(Array.from({ length: 12 }, () => extractReceipt(null, RECEIPT, { meter: aiMeter(db, "ws_rush") })));
    // Another workspace has a budget of its own.
    await extractReceipt(null, RECEIPT, { meter: aiMeter(db, "ws_calm") });
  });
  assert.equal(calls, 2);
  const rows = rowsOf(db, "ws_rush");
  assert.equal(rows.length, 12, "one row for each receipt");
  assert.equal(rows.filter((r) => r.outcome === "fallback").length, 11);
  assert.equal(tokensUsed(db, "ws_rush"), 8048, "what was set aside is corrected to the real size");
});

test("a call that never came back keeps what was set aside for it", () => {
  const db = openDb(":memory:");
  const before = process.env.AI_DAILY_TOKEN_CAP;
  process.env.AI_DAILY_TOKEN_CAP = "1000";
  try {
    assert.equal(aiMeter(db, "ws_gone").allow(), true);
    assert.equal(aiMeter(db, "ws_gone").allow(), false);
    assert.ok(tokensUsed(db, "ws_gone") >= 1_000);
  } finally {
    if (before === undefined) delete process.env.AI_DAILY_TOKEN_CAP;
    else process.env.AI_DAILY_TOKEN_CAP = before;
  }
});

test("a huge text file goes to the AI only as far as the rules read it", async () => {
  let sent = 0;
  const file = { bytes: Buffer.from(`${RECEIPT}\n${"word ".repeat(700_000)}`), mime: "text/plain", name: "receipt.txt" };
  await withClaude(200_000, (body) => ((sent = body.length), cutShort), async () => {
    assert.match((await extractReceipt(file)).risk?.doubt ?? "", /too long to read in full/);
  });
  assert.ok(sent > 20_000 && sent < 60_000, `${sent} characters were sent`);
});
