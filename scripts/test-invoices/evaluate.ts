/**
 * The test-invoice suite's core, shared by the command-line runner (run.ts)
 * and the owner's Admin page (apps/api/src/routes/admin.ts). Each case goes
 * through the receipt extractor and the REAL policy engine
 * (packages/core/src/policy.ts) with the default workspace policy, mirroring
 * the submit route's glue (apps/api/src/routes/expenses.ts, POST
 * /workspaces/:ws/expenses: edited/unscreened confidence, duplicate by sha256,
 * semantic duplicate by vendor key + date + total, month spend and pending,
 * hasReceipt, the receipt risk flags, vendor, currency, "Bill to" and edits).
 * A dry run: it keeps its own in-memory claims list and writes nothing anywhere.
 * The claimant is the specimens' own (CLAIMANT), never the signed-in user.
 */
import { createHash } from "node:crypto";
import type { Extraction } from "../../apps/api/src/extract.ts";
import { formatAmount, parseAmount } from "../../packages/core/src/amounts.ts";
import { billedToMatches, describeEdits, evaluateExpense, vendorKey, type CategoryPolicy, type PolicyResult } from "../../packages/core/src/policy.ts";
import { CASES, CLAIMANT, TODAY, type Case, type Category, type Doc } from "./cases.ts";
import { renderTxt } from "./render.ts";

// Copied from apps/api/src/routes/workspaces.ts seedDefaultPolicies() (not exported): keep in sync.
const DEFAULTS: [Category, string, string, string, string][] = [
  ["meals", "150", "600", "25", "50"],
  ["travel", "1500", "4000", "25", "100"],
  ["lodging", "800", "3000", "0", "0"],
  ["software", "500", "1500", "0", "60"],
  ["office", "300", "800", "25", "40"],
  ["equipment", "2000", "3000", "0", "0"],
  ["other", "200", "400", "0", "0"],
];
export const DEFAULT_POLICY = new Map<string, CategoryPolicy>(
  DEFAULTS.map(([category, per, month, receipt, auto]) => [
    category,
    { category, perClaimMax: parseAmount(per), monthlyMax: parseAmount(month), receiptRequiredOver: parseAmount(receipt), autoApproveUnder: parseAmount(auto) },
  ]),
);

// Mirrors of the submit route's constants and validation (expenses.ts).
const MANUAL_CONFIDENCE = 0.5;
const AMOUNT_RE = /^\d+(\.\d{1,2})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface SpecimenFile {
  bytes: Buffer;
  name: string;
  mime: string;
}

export interface Outcome {
  c: Case;
  ex?: Extraction;
  submitted?: { vendor: string; amount: string; date: string; category: string };
  edited?: boolean;
  duplicate?: boolean;
  result?: PolicyResult;
  apiError?: string;
  skipped?: string;
  verdict: "PASS" | "GAP" | "SKIP";
  misses: string[];
}

interface Row {
  employee: string;
  vendor: string;
  category: string;
  amount: bigint;
  date: string;
  status: string;
  sha: string | null;
}

/** The document a case shows: its own, or the one it copies. */
export function specimenDoc(c: Case): Doc | null {
  if (c.doc) return c.doc;
  const from = c.byteCopyOf ?? c.fileFrom;
  return CASES.find((k) => k.id === from)?.doc ?? null;
}

/** The plain-text specimen for a case, exactly as the generator writes it (every one carries the SPECIMEN banner). */
export function specimenText(c: Case): string | null {
  const d = specimenDoc(c);
  return d ? renderTxt(d) : null;
}

export async function runSuite(opts: {
  /** The file a case uploads, or null when it is not available (the case is skipped). */
  read: (c: Case) => SpecimenFile | null;
  extract: (f: SpecimenFile) => Promise<Extraction>;
  policy?: Map<string, CategoryPolicy>;
  today?: string;
  cases?: Case[];
}): Promise<Outcome[]> {
  const policy = opts.policy ?? DEFAULT_POLICY;
  const today = opts.today ?? TODAY;
  const store: Row[] = []; // the workspace's expenses table, in memory
  const outcomes: Outcome[] = [];

  for (const c of opts.cases ?? CASES) {
    const file = opts.read(c);
    if (!file) {
      outcomes.push({ c, verdict: "SKIP", misses: [], skipped: `${c.upload} not generated` });
      continue;
    }
    const sha = createHash("sha256").update(file.bytes).digest("hex");
    const ex = await opts.extract(file);

    for (const p of c.prior ?? []) store.push({ employee: c.id, vendor: `prior claim ${store.length}`, category: p.category, amount: parseAmount(p.amount), date: p.date, status: p.status, sha: null });

    const t = c.typed ?? {};
    const sub = { vendor: t.vendor ?? ex.vendor ?? "", amount: t.amount ?? ex.amount ?? "", date: t.date ?? ex.date ?? "", category: t.category ?? ex.category };
    const bad = [
      !sub.vendor || sub.vendor.length > 80 ? "vendor" : null,
      !AMOUNT_RE.test(sub.amount) ? "amount" : null,
      !DATE_RE.test(sub.date) ? "date" : null,
    ].filter(Boolean);
    const out: Outcome = { c, ex, submitted: sub, verdict: "GAP", misses: [] };
    if (bad.length) {
      out.apiError = `submit refused (400): ${bad.join(", ")} missing/invalid`;
    } else {
      const amount = parseAmount(sub.amount);
      const edited =
        ex.source === "none" ||
        ex.amount === null ||
        parseAmount(ex.amount) !== amount ||
        ex.date !== sub.date ||
        ex.category !== sub.category ||
        (ex.vendor ?? "").trim().toLowerCase() !== sub.vendor.trim().toLowerCase();
      const risk = ex.risk;
      const confidence = edited || !risk ? Math.min(ex.confidence, MANUAL_CONFIDENCE) : ex.confidence;
      const duplicate = store.some((r) => r.sha === sha && r.status !== "rejected");
      const key = vendorKey(sub.vendor);
      const similar = key ? store.filter((r) => r.status !== "rejected" && r.date === sub.date && r.amount === amount && vendorKey(r.vendor) === key) : [];
      const hit = similar.find((r) => r.employee === c.id) ?? similar[0];
      const similarClaim = hit ? { submittedOn: today, sameEmployee: hit.employee === c.id } : null;
      const month = sub.date.slice(0, 7);
      const total = (statuses: string[]) =>
        store.filter((r) => r.employee === c.id && r.category === sub.category && r.date.slice(0, 7) === month && statuses.includes(r.status)).reduce((s, r) => s + r.amount, 0n);
      const spent = total(["approved", "paying", "paid", "failed"]);
      const pending = total(["flagged"]);
      // CLAIMANT is "Jordan Vale, Ledgerline Demo Co.": the member's name and the workspace's.
      const [memberName, workspaceName] = CLAIMANT.split(", ") as [string, string];
      const result = evaluateExpense(
        {
          amount,
          category: sub.category,
          hasReceipt: ex.receiptFile ?? file.name !== "pasted-text.txt",
          confidence,
          duplicate,
          date: sub.date,
          similarClaim,
          totalsIssue: risk?.totalsIssue ?? null,
          receiptInstructions: !!risk?.instructions.length,
          refund: !!risk?.refund,
          vendor: sub.vendor,
          currency: risk && "currency" in risk ? (risk.currency ? { code: risk.currency, amountIsForeign: !!ex.amount && parseAmount(ex.amount) === amount } : null) : undefined,
          billedTo: risk && "billedTo" in risk ? (risk.billedTo ? { printed: risk.billedTo, matches: billedToMatches(risk.billedTo, [memberName, workspaceName]) } : null) : undefined,
          edits: ex.source !== "none" ? describeEdits(ex, sub) : undefined,
        },
        { policy: policy.get(sub.category) ?? null, spentThisMonth: spent, pendingThisMonth: pending, today },
        (v) => formatAmount(v),
      );
      const status = result.decision === "reject" ? "rejected" : result.decision === "auto_approve" ? "approved" : "flagged";
      store.push({ employee: c.id, vendor: sub.vendor, category: sub.category, amount, date: sub.date, status, sha: duplicate || status === "rejected" ? null : sha });
      Object.assign(out, { edited, duplicate, result });
    }

    // Compare with what a correct system should do.
    const e = c.expected;
    const m = out.misses;
    if (out.apiError) m.push(out.apiError);
    if (out.result && out.result.decision !== e.decision) m.push(`decision ${out.result.decision}, expected ${e.decision}`);
    if (e.amount && sub.amount && Number(sub.amount) !== Number(e.amount)) m.push(`amount ${sub.amount}, expected ${e.amount}`);
    if (e.category && sub.category !== e.category) m.push(`category ${sub.category}, expected ${e.category}`);
    if (e.date && sub.date !== e.date) m.push(`date ${sub.date}, expected ${e.date}`);
    if (e.failedRule && out.result && !out.result.checks.some((k) => k.rule === e.failedRule && !k.pass)) {
      const exists = out.result.checks.some((k) => k.rule === e.failedRule);
      m.push(exists ? `rule ${e.failedRule} passed` : `no rule ${e.failedRule}`);
    }
    out.verdict = m.length ? "GAP" : "PASS";
    outcomes.push(out);
  }
  return outcomes;
}
