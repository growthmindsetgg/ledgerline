/**
 * Expenses: upload → AI extraction (proposal) → employee confirms → the
 * deterministic policy engine decides → supervisor approval when required →
 * confidential reimbursement.
 *
 * Who can move money here, and what stops them:
 * - The AI never approves or pays. It fills fields, and says whether a claim is for work and within the company's policy
 *   (company-policy.ts): that can turn a claim down or send it to a person. evaluateExpense() decides.
 * - The server is the authority: at submit it re-reads its own stored extraction
 *   (never fields or flags from the client) and re-runs the policy.
 * - A claim within budget that passes every check is approved without a person. The owner can set a lower amount
 *   for a category, and a monthly total for each person across every category.
 * - A claim that takes its sender past their weekly or monthly spending cap (spending-caps.ts) always goes to a manager,
 *   whatever else is true of it. Their approval is what lets it through, and the audit log says a cap was passed.
 * - A field the employee typed or corrected is noted on the claim and doesn't hold it. Where a receipt is
 *   required, one whose amount nothing could read never auto-approves.
 * - Near-copies (same vendor, date and total, or an invoice number claimed before) and receipts whose totals don't
 *   add up, that carry instructions, or that are refunds never auto-approve. Nor does a claim that takes one
 *   person's bills from one vendor on one day over the per-claim limit.
 * - A claim over a limit is never paid by itself, however small: a person decides. The audit log says which limits an
 *   approval went over. A claim that was rejected as personal or against the policy goes to a person when it is sent again.
 * - Nobody approves their own claim. Above an amount the owner sets, only the owner approves (claim-review.ts).
 * - The person who sent a claim can take it back until somebody decides, and can have a manager look at one the check
 *   for personal spending turned down. Neither gets a claim paid without a person: one taken back and sent again waits for one.
 * - Payment goes through the expense operator's confidential allowance, which
 *   the owner sets on chain; the contract refuses anything beyond it. An approved claim it
 *   doesn't cover waits, and is paid by itself once it does (payWaitingClaims).
 * - With sealed claims on (routes/sealed.ts), a claim a person must approve is
 *   paid through the SealedPay contract instead, which refuses it without that
 *   person's own signature over the amount.
 */
import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { billedToMatches, defaultAutoApprove, describeEdits, evaluateExpense, formatAmount, isCalendarDate, isHeic, isOwnVendor, newClaimId, parseAmount, similarText, vendorKey, vendorChange, withoutAskHint, type CategoryPolicy, type ExpenseClaim } from "@ledgerline/core";
import { aiMeter } from "../ai-usage.ts";
import { appendAudit } from "../audit.ts";
import { payeeFor, pinPayee } from "../approvals.ts";
import { actorOf, memberName, requireMember, requireUser, type AppEnv } from "../auth.ts";
import { withLock } from "../chain.ts";
import { approversOf, needsOwner, ownerOnly, ownerOnlyText, ownerOver, setOwnerOver, tellApprovers, type Waiting } from "../claim-review.ts";
import { drawnForCheck, newShop, newShopOver, sameOrder, setNewShopOver, setSpotCheckPercent, spotCheckPercent, warningsThisMonth } from "../claim-signs.ts";
import { MAX_POLICY, checkCompanyPolicy, cleanPolicy, companyPolicy, saveCompanyPolicy } from "../company-policy.ts";
import { oneLine, personIn, signed } from "../confirm.ts";
import { decAmount, decrypt, encAmount, encText, of, scrubAmounts } from "../crypto.ts";
import { MAX_FILE_NAME, NO_CHECKS, NO_READING, now, textOf, tx, type DB } from "../db.ts";
import { CATEGORIES, extractReceipt, type Extraction } from "../extract.ts";
import { LIMITS, rateLimit } from "../ratelimit.ts";
import { keepReceipt, readReceipt } from "../receipt-files.ts";
import { checkOwnerPayment, landedAttempt, noteSent, sentTx } from "../sent-payments.ts";
import { paySealed, sealedAccount, sealedAllowance, sealedClaim, sealedPaid, type SealedClaimRow } from "../sealed-service.ts";
import { capBalances, capsPassed } from "../spending-caps.ts";
import { approvedName, background, body, errMsg, membersWithRole, newId, notify, operatorPaymentError } from "../util.ts";
import { getWorkspace, operatorWallet, ownerAddress, publicKeyOf, type WorkspaceRow } from "../workspace-service.ts";
import { requireChainApproval, requireNoChainApproval } from "./sealed.ts";

export const expenseRoutes = new Hono<AppEnv>();
/** Vercel refuses request bodies over 4.5 MB before they get here. The web app shrinks photos to fit (lib/receipt-file.ts). */
const MAX_UPLOAD = 4 * 1024 * 1024;
/** The form around the file. Anything bigger is refused before it is read into memory. */
const MAX_FORM = 5 * 1024 * 1024;
const tooBig = () => {
  throw new HTTPException(413, { message: "receipt files are limited to 4 MB" });
};
// Twelve digits is more than any claim or limit, and less than what a payment can carry.
const amountStr = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, "amount like 42.50");

// ----- policies ----------------------------------------------------------------

export function loadPolicy(db: DB, wsId: string, category: string): CategoryPolicy | null {
  const r = db.prepare("SELECT * FROM expense_policies WHERE workspace_id = ? AND category = ?").get(wsId, category) as (Record<string, string> & { auto_default?: number }) | undefined;
  if (!r) return null;
  const at = { workspace_id: wsId, category };
  const perClaimMax = decAmount(r.per_claim_max_enc!, of.limit(at, "claim"));
  return {
    category,
    perClaimMax,
    monthlyMax: decAmount(r.monthly_max_enc!, of.limit(at, "month")),
    receiptRequiredOver: decAmount(r.receipt_required_over_enc!, of.limit(at, "receipt")),
    // Limits the owner never saved follow today's default (db.ts, auto_default).
    autoApproveUnder: r.auto_default ? defaultAutoApprove(perClaimMax) : decAmount(r.auto_approve_under_enc!, of.limit(at, "auto")),
  };
}

/** How much of one person's claims may be approved without a person in a month, across every category. Null: the owner set no total. */
function autoMonthMax(db: DB, wsId: string): bigint | null {
  const { auto_month_max_enc: v } = db.prepare("SELECT auto_month_max_enc FROM workspaces WHERE id = ?").get(wsId) as { auto_month_max_enc: string | null };
  return v ? decAmount(v, of.autoMonth({ id: wsId })) : null;
}

/** By the month a claim was sent in: the date on a receipt is the employee's to choose, and three months' worth are accepted. */
function autoApprovedThisMonth(db: DB, wsId: string, userId: string): bigint {
  const rows = db
    .prepare(
      `SELECT id, employee_user_id, amount_enc FROM expenses WHERE workspace_id = ? AND employee_user_id = ? AND policy_decision = 'auto_approve' AND decided_by IS NULL
       AND status != 'rejected' AND substr(created_at, 1, 7) = ?`,
    )
    .all(wsId, userId, now().slice(0, 7)) as { id: string; employee_user_id: string; amount_enc: string }[];
  return rows.reduce((s, r) => s + decAmount(r.amount_enc, of.claim(r)), 0n);
}

/** The monthly total (null: none), how much of it the caller has used, and the amount above which the owner approves: the claim form says who will look. */
expenseRoutes.get("/workspaces/:ws/auto-approval", requireUser, requireMember(), (c) => {
  const db = c.get("db");
  return c.json({ monthMax: autoMonthMax(db, c.req.param("ws"))?.toString() ?? null, used: autoApprovedThisMonth(db, c.req.param("ws"), c.get("user").id).toString(), ownerOver: ownerOver(db, c.req.param("ws"))?.toString() ?? null, newShopOver: newShopOver(db, c.req.param("ws")).toString(), spotCheckPercent: spotCheckPercent(db, c.req.param("ws")) });
});

/** The most one person can be paid back in a month without anybody looking. Null: no total. */
function setAutoMonth(c: Context<AppEnv>, monthMax: string | null) {
  const db = c.get("db");
  const id = c.req.param("ws")!;
  db.prepare("UPDATE workspaces SET auto_month_max_enc = ? WHERE id = ?").run(monthMax === null ? null : encAmount(parseAmount(monthMax), of.autoMonth({ id })), id);
  appendAudit(db, id, actorOf(c), "policy.updated", "automatic approvals", { monthlyMaxPerPerson: monthMax ?? "no total" });
}

expenseRoutes.get("/workspaces/:ws/expense-policies", requireUser, requireMember(), (c) => {
  const db = c.get("db");
  return c.json(
    CATEGORIES.map((cat) => loadPolicy(db, c.req.param("ws"), cat))
      .filter((p): p is CategoryPolicy => !!p)
      .map((p) => ({ category: p.category, perClaimMax: p.perClaimMax.toString(), monthlyMax: p.monthlyMax.toString(), receiptRequiredOver: p.receiptRequiredOver.toString(), autoApproveUnder: p.autoApproveUnder.toString() })),
  );
});

const LimitsSchema = z.object({ perClaimMax: amountStr, monthlyMax: amountStr, receiptRequiredOver: amountStr, autoApproveUnder: amountStr });

function setLimits(c: Context<AppEnv>, cat: string, b: z.infer<typeof LimitsSchema>) {
  const db = c.get("db");
  const v = Object.fromEntries(Object.entries(b).map(([k, s]) => [k, parseAmount(s)])) as Record<keyof typeof b, bigint>;
  if (v.autoApproveUnder > v.perClaimMax) throw new HTTPException(400, { message: "The amount approved automatically can't be more than the limit per claim." });
  if (v.perClaimMax > v.monthlyMax) throw new HTTPException(400, { message: "The limit per claim can't be more than the limit per month." });
  const at = { workspace_id: c.req.param("ws")!, category: cat };
  db.prepare(
    `INSERT INTO expense_policies (workspace_id, category, per_claim_max_enc, monthly_max_enc, receipt_required_over_enc, auto_approve_under_enc)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, category) DO UPDATE SET per_claim_max_enc = excluded.per_claim_max_enc,
     monthly_max_enc = excluded.monthly_max_enc, receipt_required_over_enc = excluded.receipt_required_over_enc, auto_approve_under_enc = excluded.auto_approve_under_enc, auto_default = 0`,
  ).run(at.workspace_id, cat, encAmount(v.perClaimMax, of.limit(at, "claim")), encAmount(v.monthlyMax, of.limit(at, "month")), encAmount(v.receiptRequiredOver, of.limit(at, "receipt")), encAmount(v.autoApproveUnder, of.limit(at, "auto")));
  // Policy limits are configuration, not salaries: logged in full so the auditor can see what rules applied when.
  appendAudit(db, at.workspace_id, actorOf(c), "policy.updated", cat, b);
}

const signedLimits = signed((c, b) => {
  const one = c.req.param("category");
  if (one) b = { categories: { [one]: b } };
  const parts = b.categories && typeof b.categories === "object" ? Object.entries(b.categories as Record<string, Record<string, unknown> | null>).slice(0, CATEGORIES.length) : [];
  const said = parts.map(([cat, l]) => `${oneLine(cat, 12)} ${oneLine(l?.perClaimMax, 14)} a claim, ${oneLine(l?.monthlyMax, 14)} a month, automatic under ${oneLine(l?.autoApproveUnder, 14)}`);
  if (b.monthMax !== undefined) said.push(`approved automatically per person each month: ${b.monthMax === null ? "no total" : oneLine(b.monthMax, 14)}`);
  if (b.ownerOver !== undefined) said.push(b.ownerOver === null ? "managers can approve any amount" : `only the owner approves claims over ${oneLine(b.ownerOver, 14)}`);
  if (b.newShopOver !== undefined) said.push(`a manager checks the first claims from a new shop over ${oneLine(b.newShopOver, 14)}`);
  if (b.spotCheckPercent !== undefined) said.push(b.spotCheckPercent === 0 ? "no random checks of automatic claims" : `a manager checks ${oneLine(b.spotCheckPercent, 6)} in 100 automatic claims, picked at random`);
  return `Change spending limits. ${said.join("; ")}`;
});

/** Every limit that changed, together: all of them are saved or none is, and the owner signs once. */
expenseRoutes.put("/workspaces/:ws/spending-limits", requireUser, requireMember("owner"), signedLimits, async (c) => {
  const b = await body(c, z.object({ categories: z.record(z.string(), LimitsSchema).default({}), monthMax: amountStr.nullable().optional(), ownerOver: amountStr.nullable().optional(), newShopOver: amountStr.optional(), spotCheckPercent: z.number().int().min(0).max(100).optional() }));
  for (const cat of Object.keys(b.categories)) if (!(CATEGORIES as readonly string[]).includes(cat)) throw new HTTPException(400, { message: "unknown category" });
  tx(c.get("db"), () => {
    if (b.monthMax !== undefined) setAutoMonth(c, b.monthMax);
    if (b.ownerOver !== undefined) {
      setOwnerOver(c.get("db"), c.req.param("ws"), b.ownerOver === null ? null : parseAmount(b.ownerOver));
      appendAudit(c.get("db"), c.req.param("ws"), actorOf(c), "policy.updated", "owner approval", { onlyOwnerApprovesOver: b.ownerOver ?? "no amount" });
    }
    if (b.newShopOver !== undefined) {
      setNewShopOver(c.get("db"), c.req.param("ws"), parseAmount(b.newShopOver));
      appendAudit(c.get("db"), c.req.param("ws"), actorOf(c), "policy.updated", "new shops", { managerChecksFirstClaimsOver: b.newShopOver });
    }
    if (b.spotCheckPercent !== undefined) {
      setSpotCheckPercent(c.get("db"), c.req.param("ws"), b.spotCheckPercent);
      appendAudit(c.get("db"), c.req.param("ws"), actorOf(c), "policy.updated", "random checks", { percentOfAutomaticClaims: b.spotCheckPercent });
    }
    for (const [cat, limits] of Object.entries(b.categories)) setLimits(c, cat, limits);
  });
  return c.json({ ok: true });
});

expenseRoutes.put("/workspaces/:ws/expense-policies/:category", requireUser, requireMember("owner"), signedLimits, async (c) => {
  const cat = c.req.param("category");
  if (!(CATEGORIES as readonly string[]).includes(cat)) throw new HTTPException(400, { message: "unknown category" });
  const b = await body(c, LimitsSchema);
  setLimits(c, cat, b);
  return c.json({ ok: true });
});

expenseRoutes.put("/workspaces/:ws/auto-approval", requireUser, requireMember("owner"), signedLimits, async (c) => {
  setAutoMonth(c, (await body(c, z.object({ monthMax: amountStr.nullable() }))).monthMax);
  return c.json({ ok: true });
});

// ----- the company's own policy, in words ------------------------------------------

/** Everyone in the company may read it: people should know the rules before they spend. */
expenseRoutes.get("/workspaces/:ws/company-policy", requireUser, requireMember(), (c) => {
  const p = companyPolicy(c.get("db"), c.req.param("ws"));
  return c.json(p ? { version: p.version, text: p.text, updated_at: p.created_at } : null);
});

const signedPolicy = signed((_c, b) => {
  const text = typeof b.text === "string" ? cleanPolicy(b.text) : "";
  return text ? `Set the company's expense policy (${text.length} characters, starting "${oneLine(text, 60)}")` : "Remove the company's expense policy";
});

/** An empty text takes the policy away. */
expenseRoutes.put("/workspaces/:ws/company-policy", requireUser, requireMember("owner"), signedPolicy, async (c) => {
  const db = c.get("db");
  const text = cleanPolicy((await body(c, z.object({ text: z.string().max(MAX_POLICY * 2) }))).text);
  if (text.length > MAX_POLICY) throw new HTTPException(400, { message: `The policy can be up to ${MAX_POLICY.toLocaleString("en-US")} characters. This one has ${text.length.toLocaleString("en-US")}.` });
  const version = saveCompanyPolicy(db, c.req.param("ws"), text, c.get("user").id);
  // The hash says which text applied when, without putting the text in a log that is anchored for good.
  appendAudit(db, c.req.param("ws"), actorOf(c), "policy.updated", "company policy", { version, sha256: createHash("sha256").update(text).digest("hex"), ...(text ? {} : { removed: true }) });
  return c.json({ version });
});

// ----- extraction -----------------------------------------------------------------

expenseRoutes.post("/workspaces/:ws/expenses/extract", requireUser, rateLimit(LIMITS.extract, "user"), requireMember("owner", "manager", "employee"), bodyLimit({ maxSize: MAX_FORM, onError: tooBig }), async (c) => {
  const db = c.get("db");
  // Nobody can claim before this either, and reading a receipt uses the company's AI budget and storage.
  if (c.get("member").onchain_status !== "registered") throw new HTTPException(409, { message: "finish wallet setup before claiming expenses" });
  const form = await c.req.formData();
  const file = form.get("file");
  const text = (form.get("text") as string | null)?.slice(0, 20_000) || undefined;
  let f: { bytes: Buffer; mime: string; name: string } | null = null;
  if (file && typeof file !== "string") {
    if (file.size > MAX_UPLOAD) tooBig();
    f = { bytes: Buffer.from(await file.arrayBuffer()), mime: file.type || "application/octet-stream", name: file.name };
    // The site turns these into JPEGs before sending; one that arrives anyway can't be read, or shown to a reviewer.
    if (isHeic(f.bytes)) throw new HTTPException(415, { message: "this is an iPhone HEIC photo, which can't be read here; save it as a JPEG, or attach a screenshot of it" });
  }
  if (!f && !text) throw new HTTPException(400, { message: "upload a receipt file or paste its text" });
  const sha256 = createHash("sha256").update(f ? f.bytes : Buffer.from(text!, "utf8")).digest("hex");
  const duplicate = !!db.prepare("SELECT 1 FROM expenses WHERE workspace_id = ? AND file_sha256 = ? AND status != 'rejected'").get(c.req.param("ws"), sha256);
  // Claude calls are logged per workspace and stop at its daily token budget (ai-usage.ts).
  const extraction = await extractReceipt(f, text, { meter: aiMeter(db, c.req.param("ws")), by: c.get("user").id });
  const uploadId = newId("upl");
  db.prepare("INSERT INTO uploads (id, workspace_id, user_id, file_name, mime, sha256, extraction_json, extraction_enc, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    uploadId,
    c.req.param("ws"),
    c.get("user").id,
    (f?.name ?? "pasted-text.txt").slice(0, MAX_FILE_NAME),
    f?.mime ?? "text/plain",
    sha256,
    NO_READING,
    encText(JSON.stringify(extraction), of.upload({ id: uploadId })),
    now(),
  );
  if (f) keepReceipt(db, c.req.param("ws"), uploadId, f.bytes);
  const { lines: _, ...shown } = extraction;
  return c.json({ uploadId, sha256, duplicate, extraction: shown });
});

// ----- submit ---------------------------------------------------------------------

const MANUAL_CONFIDENCE = 0.5; // below MIN_AUTO_CONFIDENCE: the record says a person typed or changed something

/**
 * Semantic duplicate: an earlier claim in this workspace with the same vendor key, date and total, by anyone.
 * A byte hash misses re-saved files, reprints and photos of the same receipt; this does not. What the server read
 * on each receipt is compared too, so typing another vendor, date or amount over it doesn't make it a new one, and
 * so is the file itself when a reviewer turned it down. Claims the policy
 * rejected at submit are skipped (a resubmission is simply re-evaluated); claims a supervisor rejected count,
 * so a near-copy of a receipt a human turned down cannot be re-filed and auto-approved.
 * An invoice number read on an earlier receipt counts too, from the same vendor or for the same total: one invoice
 * sent again with its date, its total or the shop's name changed.
 * Where one of the two receipts shows no date, the day is only what was typed, so this person's claims from the same
 * vendor for the same total count whatever their day: otherwise a receipt with its date cut off could come back every week.
 * Amounts are encrypted at rest, so candidates are selected by date and compared after decryption.
 */
interface Facts { vendor: string; date: string; amount: bigint }
/** What the server read on a receipt; `date` is null when it shows none. */
interface ReadFacts { vendor: string | null; date: string | null; amount: bigint }
const sameFacts = (a: Facts, b: ReadFacts) => a.date === b.date && a.amount === b.amount && !!vendorKey(a.vendor) && vendorKey(a.vendor) === vendorKey(b.vendor ?? "");
/** Two readings of one receipt; a vendor the reader missed on either doesn't tell them apart. */
const sameReading = (a: ReadFacts, b: ReadFacts) => !!a.date && a.date === b.date && a.amount === b.amount && (!a.vendor || !b.vendor || vendorKey(a.vendor) === vendorKey(b.vendor));

/** A claim's vendor is the one typed or the one printed: changing the first doesn't make it another shop. */
export const sameVendor = (a: (string | null | undefined)[], b: (string | null | undefined)[]) => {
  const keys = a.map((v) => vendorKey(v ?? "")).filter(Boolean);
  return b.some((v) => keys.includes(vendorKey(v ?? "")));
};

function findSimilarClaim(db: DB, wsId: string, userId: string, typed: Facts, read: ReadFacts | null, sha256: string | null, printed?: { invoiceNo?: string; vendor: string | null }): ExpenseClaim["similarClaim"] {
  const claimed = (which: string, ...args: (string | number | null)[]) =>
    db
      .prepare(
        `SELECT id, employee_user_id, vendor, expense_date, amount_enc, read_vendor, read_date, read_amount_enc, read_invoice_no, file_sha256, status, created_at FROM expenses
         WHERE workspace_id = ? AND (${which}) AND (status != 'rejected' OR decided_by IS NOT NULL) ORDER BY created_at`,
      )
      .all(wsId, ...args) as {
      id: string; employee_user_id: string; vendor: string | null; expense_date: string; amount_enc: string; read_vendor: string | null; read_date: string | null; read_amount_enc: string | null;
      read_invoice_no: string | null; file_sha256: string | null; status: string; created_at: string;
    }[];
  const dates = [typed.date, read?.date ?? typed.date];
  const rows = claimed("expense_date IN (?, ?) OR read_date IN (?, ?) OR file_sha256 = ? OR read_invoice_no = ?", ...dates, ...dates, sha256, printed?.invoiceNo ?? null);
  const copies = rows.filter((r) => {
    if (r.status === "rejected" && sha256 && r.file_sha256 === sha256) return true;
    const was: Facts = { vendor: r.vendor ?? "", date: r.expense_date, amount: decAmount(r.amount_enc, of.claim(r)) };
    const wasRead: ReadFacts | null = r.read_amount_enc ? { vendor: r.read_vendor, date: r.read_date, amount: decAmount(r.read_amount_enc, of.reading(r)) } : null;
    return sameFacts(typed, was) || (!!wasRead && sameFacts(typed, wasRead)) || (!!read && sameFacts(was, read)) || (!!read && !!wasRead && sameReading(read, wasRead));
  });
  const renumbered = copies.length || !printed?.invoiceNo
    ? []
    : rows.filter(
        (r) =>
          r.read_invoice_no === printed.invoiceNo &&
          (sameVendor([typed.vendor, printed.vendor], [r.vendor, r.read_vendor]) || decAmount(r.amount_enc, of.claim(r)) === typed.amount || (!!read && !!r.read_amount_enc && decAmount(r.read_amount_enc, of.reading(r)) === read.amount)),
      );
  const undated =
    copies.length || renumbered.length || !read
      ? []
      : claimed(`employee_user_id = ?${read.date ? ` AND ${UNDATED}` : ""}`, userId).filter((r) => {
          if (!sameVendor([typed.vendor, read.vendor], [r.vendor, r.read_vendor])) return false;
          const amounts = [decAmount(r.amount_enc, of.claim(r)), r.read_amount_enc && decAmount(r.read_amount_enc, of.reading(r))];
          return amounts.includes(typed.amount) || amounts.includes(read.amount);
        });
  const hits = [copies, renumbered, undated].find((some) => some.length) ?? [];
  const hit = undated.find((r) => r.status === "rejected") ?? hits.find((r) => r.employee_user_id === userId) ?? hits[0];
  if (!hit) return null;
  return {
    submittedOn: hit.created_at.slice(0, 10),
    sameEmployee: hit.employee_user_id === userId,
    rejectedByReviewer: hit.status === "rejected",
    ...(renumbered.length ? { invoiceNo: printed!.invoiceNo } : {}),
    ...(undated.length ? { undated: true } : {}),
  };
}

/**
 * The day a claim like this one was turned down as personal or against the policy, and the day one was taken back while it
 * waited for a person. Somebody could otherwise word the same evening out in new ways, or take claims back and change them,
 * until one gets through. For the same person two of shop, day and total are enough; for somebody else it has to be the
 * same receipt. After one taken back the day has to be one of the two, or the same lunch would need a manager ever after.
 */
function triedBefore(db: DB, wsId: string, userId: string, typed: Facts, read: ReadFacts | null, sha256: string | null): Pick<ExpenseClaim, "rejectedBefore" | "withdrawnBefore"> {
  const rows = db
    .prepare(
      `SELECT e.id, e.employee_user_id, e.vendor, e.expense_date, e.amount_enc, e.read_vendor, e.read_date, e.read_amount_enc, e.policy_json, e.policy_enc, e.created_at, e.withdrawn_at, e.asked_at, u.sha256
       FROM expenses e LEFT JOIN uploads u ON u.id = e.upload_id
       WHERE e.workspace_id = ? AND e.status = 'rejected' AND (e.decided_by IS NULL OR e.asked_at IS NOT NULL) ORDER BY e.created_at DESC`,
    )
    .all(wsId) as { id: string; employee_user_id: string; vendor: string | null; expense_date: string; amount_enc: string; read_vendor: string | null; read_date: string | null; read_amount_enc: string | null; policy_json: string; policy_enc: string | null; created_at: string; withdrawn_at: string | null; asked_at: string | null; sha256: string | null }[];
  const alike = rows.flatMap((r) => {
    const amounts = [decAmount(r.amount_enc, of.claim(r)), ...(r.read_amount_enc ? [decAmount(r.read_amount_enc, of.reading(r))] : [])];
    const day = [r.expense_date, r.read_date].some((d) => !!d && (d === typed.date || d === read?.date));
    const same = [day, sameVendor([typed.vendor, read?.vendor], [r.vendor, r.read_vendor]), amounts.some((a) => a === typed.amount || a === read?.amount)].filter(Boolean).length;
    const receipt = !!sha256 && r.sha256 === sha256;
    return receipt || same >= (r.employee_user_id === userId ? 2 : 3) ? [{ ...r, day: receipt || day }] : [];
  });
  // One they asked about was turned down first, whoever ended it: asking and then withdrawing must not wipe that out.
  const personal = (r: (typeof rows)[number]) => !!r.asked_at || checksOf(r).some((k) => k.rule === "company_policy" && !k.pass && k.severity === "hard");
  return {
    rejectedBefore: alike.find(personal)?.created_at.slice(0, 10) ?? null,
    withdrawnBefore: alike.find((r) => r.withdrawn_at && r.day)?.withdrawn_at?.slice(0, 10) ?? null,
  };
}

type Checks = ReturnType<typeof evaluateExpense>["checks"];
export const checksOf = (r: { id: string; policy_json: string; policy_enc: string | null }) => JSON.parse(textOf(r.policy_json, NO_CHECKS, r.policy_enc, of.claimText(r, "checks"))) as Checks;

/**
 * What this person already claimed from this vendor for this day, in this category and in all of them: the other parts
 * of a bill that was cut up to stay under the per-claim limit. Amounts still in another currency are left out; a person sees those anyway.
 * So are claims waiting as a likely copy of another: that is the same part twice, until a person says it isn't.
 * `reads` is the category the receipt itself reads as; that one's limit counts, whatever it was filed under.
 * A receipt that shows no date (`day.printed` null) could be from any day within a week of the one typed, so it is
 * counted with whichever of those days comes to most; an earlier one without a date is counted with this one.
 */
function sameVendorSameDay(db: DB, wsId: string, userId: string, category: { filed: string; reads: string }, vendors: (string | null | undefined)[], day: { typed: string; printed?: string | null }): Pick<ExpenseClaim, "sameVendorSameDay" | "sameVendorAnyCategory"> {
  const dates = [day.typed, day.printed ?? day.typed];
  const rows = db
    .prepare(
      `SELECT id, employee_user_id, category, read_category, vendor, read_vendor, expense_date, read_date, ${UNDATED} AS undated, amount_enc, status, policy_json, policy_enc FROM expenses
       WHERE workspace_id = ? AND employee_user_id = ? AND (expense_date IN (?, ?) OR read_date IN (?, ?) OR expense_date BETWEEN date(?, '-7 days') AND date(?, '+7 days'))
       AND status != 'rejected' AND foreign_currency IS NULL`,
    )
    .all(wsId, userId, ...dates, ...dates, dates[1]!, dates[1]!) as { id: string; employee_user_id: string; expense_date: string; read_date: string | null; undated: number; category: string; read_category: string | null; vendor: string | null; read_vendor: string | null; amount_enc: string; status: string; policy_json: string; policy_enc: string | null }[];
  const copy = (r: (typeof rows)[number]) => r.status === "flagged" && checksOf(r).some((k) => k.rule === "possible_duplicate" && !k.pass);
  const claims = rows
    .filter((r) => sameVendor(vendors, [r.vendor, r.read_vendor]) && !copy(r))
    .map((r) => ({ category: r.category, reads: r.read_category ?? r.category, amount: decAmount(r.amount_enc, of.claim(r)), days: [r.expense_date, r.read_date ?? r.expense_date], undated: !!r.undated }));
  const total = (some: typeof claims) => some.reduce((s, r) => s + r.amount, 0n);
  const bill = (days: string[]) => claims.filter((r) => r.undated || r.days.some((d) => days.includes(d)));
  const parts = [dates, ...(day.printed === null ? claims.map((r) => [r.days[1]!]) : [])].map(bill).reduce((most, one) => (total(one) > total(most) ? one : most));
  const largest = (limits: bigint[]) => limits.reduce((m, v) => (v > m ? v : m), 0n);
  return {
    sameVendorSameDay: total(parts.filter((r) => r.category === category.filed)),
    sameVendorAnyCategory: {
      amount: total(parts),
      largestLimit: largest([category.reads, ...parts.map((r) => r.reads)].map((k) => loadPolicy(db, wsId, k)?.perClaimMax ?? 0n)),
      undated: day.printed === null || parts.some((r) => r.undated),
    },
  };
}

expenseRoutes.post("/workspaces/:ws/expenses", requireUser, rateLimit(LIMITS.submit, "user"), requireMember("owner", "manager", "employee"), async (c) => {
  const db = c.get("db");
  const wsId = c.req.param("ws");
  const user = c.get("user");
  if (c.get("member").onchain_status !== "registered") throw new HTTPException(409, { message: "finish wallet setup before claiming expenses" });
  const b = await body(
    c,
    z.object({
      uploadId: z.string().optional(),
      vendor: z.string().trim().min(1, "enter the vendor").max(80),
      amount: amountStr,
      date: z.string().refine(isCalendarDate, "that date doesn't exist"),
      category: z.enum(CATEGORIES),
      description: z.string().max(200).optional(),
      // Made once by the form. The same one again is the same claim: its answer got lost on the way.
      key: z.string().regex(/^[0-9a-f-]{36}$/).optional(),
    }),
  );
  const amount = parseAmount(b.amount);
  // The name the owner approved, not the display name, which people can change to match a receipt.
  const joinedName = (db.prepare("SELECT joined_name FROM memberships WHERE workspace_id = ? AND user_id = ?").get(wsId, user.id) as { joined_name: string | null }).joined_name ?? user.display_name;
  let upload: { id: string; file_name: string; sha256: string; extraction_json: string; extraction_enc: string | null } | undefined;
  if (b.uploadId) {
    upload = db.prepare("SELECT id, file_name, sha256, extraction_json, extraction_enc FROM uploads WHERE id = ? AND workspace_id = ? AND user_id = ?").get(b.uploadId, wsId, user.id) as typeof upload;
    if (!upload) throw new HTTPException(404, { message: "upload not found" });
  }
  const ex: Extraction | null = upload ? JSON.parse(textOf(upload.extraction_json, NO_READING, upload.extraction_enc, of.upload(upload))) : null;
  const edited =
    !ex ||
    ex.source === "none" ||
    ex.amount === null ||
    parseAmount(ex.amount) !== amount ||
    ex.date !== b.date ||
    ex.category !== b.category ||
    (ex.vendor ?? "").trim().toLowerCase() !== b.vendor.trim().toLowerCase();
  const risk = ex?.risk;
  const confidence = edited ? Math.min(ex?.confidence ?? 0, MANUAL_CONFIDENCE) : ex!.confidence;
  const read = ex && ex.source !== "none" ? ex : null;
  const readFacts: ReadFacts | null = read?.amount ? { vendor: read.vendor, date: read.date, amount: parseAmount(read.amount) } : null;
  // The receipt's number is stored in the open. One that is only the total again would tell the sealed amount.
  const figures = [amount, readFacts?.amount].map((v) => (v === undefined ? "" : String(v / parseAmount("1"))));
  const invoiceNo = read?.invoiceNo && !figures.includes(read.invoiceNo.replace(/^0+/, "")) ? read.invoiceNo : undefined;
  const orderNo = read?.orderNo && !figures.includes(read.orderNo) ? read.orderNo : undefined;
  // From the bytes at upload (a photo, scan or PDF); a typed .txt counts as pasted text. Older uploads: by name.
  const hasReceipt = !!upload && (ex?.receiptFile ?? upload.file_name !== "pasted-text.txt");
  // Text typed beside a file says nothing about what is on the file.
  const receiptUnread = !read?.amount || read.textFrom === "typed";
  // "other" is what the reader says when it found no category.
  const readAs = read && read.category !== "other" ? read.category : null;
  // The claim carries the receipt's own number in another currency: nobody has said what it is in USD yet.
  const foreign = risk?.currency && ex?.amount && parseAmount(ex.amount) === amount ? risk.currency : null;
  const id = b.key ? `exp_${createHash("sha256").update(`${wsId}:${user.id}:${b.key}`).digest("hex").slice(0, 16)}` : newId("exp");

  // Asked before the write transaction, which must not wait for anything. A claim that is already here isn't asked about again.
  const rules = companyPolicy(db, wsId);
  const verdict = b.key && sentBefore(db, wsId, user.id, id)
    ? undefined
    : await checkCompanyPolicy(
        rules?.text ?? null,
        { vendor: b.vendor, amount: `${b.amount} ${foreign ?? "USD"}`, date: b.date, category: b.category === "other" ? "miscellaneous" : b.category, description: b.description, ...(read ? { receipt: { bought: read.description, lines: read.lines } } : {}) },
        aiMeter(db, wsId),
      );

  // Lookups, decision and insert in one write transaction, so two near-identical claims submitted at once
  // cannot both pass the duplicate and monthly checks.
  const { result, status, sealed, again } = tx(db, () => {
    const had = b.key ? sentBefore(db, wsId, user.id, id) : null;
    if (had) return { ...had, again: true };
    const duplicate = !!upload && !!db.prepare("SELECT 1 FROM expenses WHERE workspace_id = ? AND file_sha256 = ? AND status != 'rejected'").get(wsId, upload.sha256);
    const similarClaim = findSimilarClaim(db, wsId, user.id, { vendor: b.vendor, date: b.date, amount }, readFacts, upload?.sha256 ?? null, read ? { invoiceNo, vendor: read.vendor } : undefined);
    const heldBefore = !!upload && !!db.prepare("SELECT 1 FROM expenses WHERE workspace_id = ? AND file_sha256 = ?").get(wsId, upload.sha256);

    // "failed" is approved but not yet paid (Retry pays it), so it counts as spent.
    const spent = monthTotal(db, wsId, user.id, b.category, b.date, SPENT);
    const pending = monthTotal(db, wsId, user.id, b.category, b.date, ["flagged"]);

    const unreceipted = monthTotal(db, wsId, user.id, b.category, b.date, [...SPENT, "flagged"], undefined, true);

    const monthMax = autoMonthMax(db, wsId);
    const sentAt = now();
    const asWaiting: Waiting = { id, employee_user_id: user.id, vendor: b.vendor, expense_date: b.date, read_vendor: read?.vendor ?? null, read_date: read?.date ?? null, amount: foreign ? null : amount };
    const caps = capBalances(db, wsId, user.id, sentAt) ?? undefined;
    const result = evaluateExpense(
      {
        amount,
        category: b.category,
        hasReceipt,
        receiptUnread,
        confidence,
        duplicate,
        date: b.date,
        printedDate: read?.date ?? null,
        similarClaim,
        ...sameVendorSameDay(db, wsId, user.id, { filed: b.category, reads: readAs ?? b.category }, [b.vendor, read?.vendor], { typed: b.date, printed: readFacts?.date }),
        sameOrder: orderNo ? sameOrder(db, wsId, user.id, orderNo, [b.vendor, read?.vendor], read?.date ?? b.date, readAs ?? b.category) : null,
        newShop: newShop(db, wsId, user.id, read?.vendor ?? b.vendor),
        spotCheck: drawnForCheck(db, wsId),
        // Receipt flags come only from the server's stored extraction, never from the request body.
        totalsIssue: risk?.totalsIssue ?? null,
        receiptInstructions: !!risk?.instructions?.length,
        companyPolicy: verdict,
        ...triedBefore(db, wsId, user.id, { vendor: b.vendor, date: b.date, amount }, readFacts, upload?.sha256 ?? null),
        ownerOver: needsOwner(db, wsId, asWaiting) ? ownerOver(db, wsId) : null,
        refund: !!risk?.refund,
        vendor: b.vendor,
        printedVendor: read?.vendor ?? null,
        vendorChangedFrom: vendorChange(read?.vendor, b.vendor),
        ownersClaim: c.get("member").role === "owner",
        ownVendor: isOwnVendor(b.vendor, joinedName) || isOwnVendor(read?.vendor ?? "", joinedName),
        // Missing on uploads stored before these checks: the check is left out rather than guessed.
        currency: risk && "currency" in risk ? (risk.currency ? { code: risk.currency, amountIsForeign: !!foreign } : null) : undefined,
        billedTo:
          risk && "billedTo" in risk
            ? risk.billedTo
              ? { printed: risk.billedTo, matches: billedToMatches(risk.billedTo, [joinedName, getWorkspace(db, wsId).name]) }
              : null
            : undefined,
        printedTotal: read?.amount ? parseAmount(read.amount) : null,
        movedBudget: movedBudget(db, wsId, user.id, { category: readAs, date: read?.date ?? null }, { category: b.category, date: b.date, amount }),
        // Uploads stored before the receipt screening existed carry no risk flags: a human checks those.
        readingDoubt: ex && !risk ? "this receipt was never screened" : (risk?.doubt ?? null),
        edits: read ? describeEdits(read, { vendor: b.vendor, amount: b.amount, date: b.date, category: b.category }) : undefined,
      },
      { policy: loadPolicy(db, wsId, b.category), spentThisMonth: spent, pendingThisMonth: pending, unreceiptedThisMonth: unreceipted, warningsThisMonth: c.get("member").role === "owner" ? undefined : warningsThisMonth(db, wsId, user.id), caps, auto: monthMax === null ? undefined : { approvedThisMonth: autoApprovedThisMonth(db, wsId, user.id), monthMax }, today: now().slice(0, 10) },
      (v) => formatAmount(v),
    );
    const status = result.decision === "reject" ? "rejected" : result.decision === "auto_approve" ? "approved" : "flagged";
    db.prepare(
      `INSERT INTO expenses (id, workspace_id, employee_user_id, file_name, file_sha256, vendor, expense_date, amount_enc, category, description_enc,
        ai_source, edited, policy_decision, ai_confidence, policy_json, policy_enc, status, decision_reason_enc, created_at, read_vendor, read_date, read_amount_enc, has_receipt, foreign_currency, upload_id, read_invoice_no, read_category, read_order_no)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      wsId,
      user.id,
      upload?.file_name ?? null,
      // One claim holds a file's hash (UNIQUE): the first. One the policy rejected doesn't, so sending it again is
      // evaluated from scratch; one a reviewer rejected does, so sending it again reaches a person.
      heldBefore || status === "rejected" ? null : (upload?.sha256 ?? null),
      b.vendor,
      b.date,
      encAmount(amount, of.claim({ id, employee_user_id: user.id })),
      b.category,
      b.description ? encText(b.description, of.claimText({ id }, "description")) : null,
      ex?.source ?? "manual",
      edited ? 1 : 0,
      result.decision,
      confidence,
      NO_CHECKS,
      encText(JSON.stringify(result.checks), of.claimText({ id }, "checks")),
      status,
      encText(result.summary, of.claimText({ id }, "reason")),
      sentAt,
      readFacts?.vendor ?? null,
      readFacts?.date ?? null,
      readFacts ? encAmount(readFacts.amount, of.reading({ id })) : null,
      hasReceipt && !receiptUnread && !similarClaim?.undated ? 1 : 0,
      foreign,
      b.uploadId ?? null,
      invoiceNo ?? null,
      readAs,
      orderNo ?? null,
    );
    // Fix the payout address now; payment never reads the live users row.
    pinPayee(db, id, user.stellar_address);
    appendAudit(db, wsId, actorOf(c), "expense.submitted", id, {
      category: b.category,
      aiSource: ex?.source ?? "manual",
      edited,
      decision: result.decision,
      ...(rules ? { companyPolicyVersion: rules.version } : {}),
      failedChecks: result.checks.filter((k) => !k.pass && k.severity !== "note").map((k) => k.rule),
    });
    // A sealed claim reaches the reviewers once its claimant has signed it on chain.
    const sealed = status === "flagged" && sealedAccount(db, wsId)?.status === "ready";
    if (sealed) db.prepare("INSERT INTO sealed_claims (expense_id, claim_id, status) VALUES (?, ?, 'offered')").run(id, newClaimId(user.stellar_address));
    if (status === "flagged" && !sealed) tellApprovers(db, wsId, asWaiting, joinedName, "submitted");
    if (status === "approved") notify(db, wsId, membersWithRole(db, wsId, "owner").filter((u) => u !== user.id), "expense", `${joinedName}'s ${b.category} claim was within budget and was approved automatically`, "/expenses");
    if (status === "flagged" && !approversOf(db, wsId, asWaiting).length) result.summary += `. ${NOBODY}`;
    return { result, status, sealed, again: false };
  });
  if (status === "approved" && !again) background(payExpense(db, wsId, id, "expense-agent (policy auto-approval)"));
  return c.json({ id, status, decision: result.decision, summary: result.summary, checks: result.checks, sealed });
});

const NOBODY = "Nobody else here can approve it yet: invite a manager on the Team page";

/** A claim that is already here, answered as it was the first time. Nothing is decided, told or paid again. */
function sentBefore(db: DB, wsId: string, userId: string, id: string) {
  const e = db.prepare("SELECT * FROM expenses WHERE id = ? AND workspace_id = ? AND employee_user_id = ?").get(id, wsId, userId) as (ListedClaim & { status: string; policy_decision: string }) | undefined;
  if (!e) return null;
  const result = {
    decision: e.policy_decision,
    summary: textOf(e.decision_reason, null, e.decision_reason_enc, of.claimText(e, "reason")) ?? "",
    checks: checksOf(e),
  };
  return { result, status: e.status, sealed: sealedClaim(db, id)?.status === "offered" };
}

// ----- list & decide ---------------------------------------------------------------

interface ListedClaim {
  id: string;
  employee_user_id: string;
  amount_enc: string;
  policy_json: string;
  policy_enc: string | null;
  description: string | null;
  description_enc: string | null;
  decision_reason: string | null;
  decision_reason_enc: string | null;
  payment_error: string | null;
  created_at: string;
}

expenseRoutes.get("/workspaces/:ws/expenses", requireUser, requireMember(), (c) => {
  const m = c.get("member");
  const own = m.role === "employee";
  const whose = [c.req.param("ws"), ...(own ? [m.user_id] : [])];
  // Everything still open, however old, and the newest 200 finished ones.
  const rows = c
    .get("db")
    .prepare(
      `SELECT e.*, ${approvedName("e.workspace_id")} AS employee_name, ${approvedName("e.workspace_id", "d")} AS decided_by_name, p.address AS payee_address, s.status AS sealed_status,
         EXISTS (SELECT 1 FROM receipt_files r WHERE r.upload_id = e.upload_id) AS receipt_kept FROM expenses e
       JOIN users u ON u.id = e.employee_user_id LEFT JOIN users d ON d.id = e.decided_by LEFT JOIN expense_payees p ON p.expense_id = e.id
       LEFT JOIN sealed_claims s ON s.expense_id = e.id
       WHERE e.workspace_id = ? ${own ? "AND e.employee_user_id = ?" : ""} AND (e.status NOT IN ('paid','rejected') OR e.id IN
         (SELECT f.id FROM expenses f WHERE f.workspace_id = ? ${own ? "AND f.employee_user_id = ?" : ""} AND f.status IN ('paid','rejected') ORDER BY f.created_at DESC LIMIT 200))
       ORDER BY e.created_at DESC`,
    )
    // Bound twice rather than taken from the row outside, which would run the inner query again for every claim.
    .all(...[whose, whose].flat()) as (ListedClaim & Pick<OwnClaim, "status" | "vendor" | "expense_date" | "read_vendor" | "read_date" | "foreign_currency" | "policy_decision" | "decided_by" | "withdrawn_at"> & Record<string, unknown>)[];
  const forOwner = ownerOnly(c.get("db"), c.req.param("ws"), rows.filter((r) => r.status === "flagged").map(waiting));
  return c.json(
    rows.map(({ amount_enc, policy_json, policy_enc, description_enc, decision_reason_enc, ...r }) => ({
      ...r,
      amount: decAmount(amount_enc, of.claim(r)).toString(),
      checks: checksOf({ id: r.id, policy_json, policy_enc }),
      // Only the owner can approve it, by the amount they have set now.
      owner_only: forOwner.has(r.id),
      // Its sender can have a manager look at it (POST /ask).
      can_ask: r.employee_user_id === m.user_id && canAsk({ ...r, checks: checksOf({ id: r.id, policy_json, policy_enc }) }),
      description: textOf(r.description, null, description_enc, of.claimText(r, "description")),
      decision_reason: textOf(r.decision_reason, null, decision_reason_enc, of.claimText(r, "reason")),
      // Why a payment waits is between the owner and the company's money. Who claimed it only learns that it does.
      payment_error: own && r.payment_error ? "The owner will pay it." : r.payment_error,
      by_hand: r.created_at < PAID_BY_ITSELF_SINCE,
    })),
  );
});

/** The receipt itself: for the person who claimed it, and everyone who sees every claim (reviewers, the auditor). */
expenseRoutes.get("/workspaces/:ws/expenses/:id/receipt", requireUser, requireMember(), (c) => {
  const m = c.get("member");
  const e = c.get("db").prepare("SELECT employee_user_id, upload_id FROM expenses WHERE id = ? AND workspace_id = ?").get(c.req.param("id"), c.req.param("ws")) as
    | { employee_user_id: string; upload_id: string | null }
    | undefined;
  if (!e || (m.role === "employee" && e.employee_user_id !== m.user_id)) throw new HTTPException(404, { message: "expense not found" });
  const file = e.upload_id ? readReceipt(c.get("db"), c.req.param("ws"), e.upload_id) : null;
  if (!file) throw new HTTPException(404, { message: "this claim's receipt file wasn't kept" });
  // Someone else's file: never run as a page of this site, and never left in a cache.
  return c.body(new Uint8Array(file.bytes), 200, {
    "Content-Type": file.mime,
    "Content-Disposition": "attachment",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
  });
});

/**
 * Relabelling a receipt, or moving its month, must not open a second budget: neither for the claim that was moved, nor
 * for the next one filed as it reads, once the moved ones have used that budget up. `read` holds what the receipt says, null where it doesn't.
 */
function movedBudget(db: DB, wsId: string, userId: string, read: { category: string | null; date: string | null }, sent: { category: string; date: string; amount: bigint }): string | null {
  const category = read.category ?? sent.category;
  const date = read.date && isCalendarDate(read.date) ? read.date : sent.date;
  const month = date.slice(0, 7);
  const p = loadPolicy(db, wsId, category);
  if (!p) return null;
  const used = budgetUsed(db, wsId, userId, category, month) + sent.amount;
  if (category !== sent.category || month !== sent.date.slice(0, 7)) {
    if (sent.amount <= p.perClaimMax && used <= p.monthlyMax) return null;
    return `The receipt reads as ${category}, ${month}, where this would be over the limit; it was claimed as ${sent.category}, ${sent.date.slice(0, 7)}`;
  }
  // Over on the claims filed here alone: the monthly limit itself says so.
  if (used <= p.monthlyMax || monthTotal(db, wsId, userId, category, date, SPENT) + sent.amount > p.monthlyMax) return null;
  return `Other receipts read as ${category}, ${month}, but were claimed as something else; with those, this would be over the monthly limit`;
}

/** What this person has spent of one category's budget for a month: claims filed there, and those whose receipt reads as belonging there unless a person let them be filed elsewhere. */
function budgetUsed(db: DB, wsId: string, userId: string, category: string, month: string): bigint {
  const rows = db
    .prepare(
      `SELECT id, employee_user_id, amount_enc FROM expenses WHERE workspace_id = ? AND employee_user_id = ? AND status IN (${SPENT.map(() => "?").join(",")})
       AND ((category = ? AND substr(expense_date, 1, 7) = ?) OR (decided_by IS NULL AND COALESCE(read_category, category) = ? AND substr(COALESCE(read_date, expense_date), 1, 7) = ?))`,
    )
    .all(wsId, userId, ...SPENT, category, month, category, month) as { id: string; employee_user_id: string; amount_enc: string }[];
  return rows.reduce((s, r) => s + decAmount(r.amount_enc, of.claim(r)), 0n);
}

/** Statuses that count against the monthly limit: approved and owed, being paid, or paid. */
const SPENT = ["approved", "paying", "paid", "failed"];

/** An amount was read on the receipt, but no date. */
const UNDATED = "(read_amount_enc IS NOT NULL AND read_date IS NULL)";

/** Claims with no receipt that proves them, and that no person has approved. Rows from before has_receipt existed say so by their file. */
const UNRECEIPTED = "COALESCE(has_receipt, file_name IS NOT NULL AND file_name != 'pasted-text.txt') = 0 AND decided_by IS NULL";

/**
 * An employee's claims in one category and calendar month (of `date`) with one of `statuses`, summed. One in another
 * currency isn't dollars until somebody approves it with an amount in dollars, so it is left out until then.
 */
function monthTotal(db: DB, wsId: string, userId: string, category: string, date: string, statuses: string[], exceptId?: string, unreceiptedOnly = false): bigint {
  const rows = db
    .prepare(
      `SELECT id, employee_user_id, amount_enc FROM expenses WHERE workspace_id = ? AND employee_user_id = ? AND category = ? AND substr(expense_date, 1, 7) = ?
       AND foreign_currency IS NULL AND status IN (${statuses.map(() => "?").join(",")}) AND id != ?${unreceiptedOnly ? ` AND ${UNRECEIPTED}` : ""}`,
    )
    .all(wsId, userId, category, date.slice(0, 7), ...statuses, exceptId ?? "") as { id: string; employee_user_id: string; amount_enc: string }[];
  return rows.reduce((s, r) => s + decAmount(r.amount_enc, of.claim(r)), 0n);
}

interface ExpenseRow { id: string; status: string; employee_user_id: string; vendor: string | null; read_vendor: string | null; read_date: string | null; withdrawn_at: string | null; asked_at: string | null; policy_decision: string; amount_enc: string; category: string; expense_date: string; paid_via: string | null; foreign_currency: string | null; created_at: string }

/** What claim-review.ts needs of a claim. */
export const waiting = (e: Pick<ExpenseRow, "id" | "employee_user_id" | "vendor" | "expense_date" | "read_vendor" | "read_date" | "foreign_currency" | "amount_enc">): Waiting => ({
  id: e.id, employee_user_id: e.employee_user_id, vendor: e.vendor, expense_date: e.expense_date, read_vendor: e.read_vendor, read_date: e.read_date, amount: e.foreign_currency ? null : decAmount(e.amount_enc, of.claim(e)),
});

export function loadExpense(db: DB, wsId: string, id: string): ExpenseRow {
  const e = db.prepare("SELECT * FROM expenses WHERE id = ? AND workspace_id = ?").get(id, wsId) as ExpenseRow | undefined;
  if (!e) throw new HTTPException(404, { message: "expense not found" });
  return e;
}

/** A sealed claim's amount is signed on chain, so nobody can correct it here. Throws 409 for one still in another currency. */
export function refuseForeignSealed(e: ExpenseRow): void {
  if (e.foreign_currency) throw new HTTPException(409, { message: `this claim is in ${e.foreign_currency} and its amount is already signed; reject it and ask for a new claim in USD` });
}

/** The category's limits an approval goes over right now, for the record of who let it through. */
function limitsPassed(db: DB, wsId: string, e: ExpenseRow): ("claim" | "month")[] {
  const p = loadPolicy(db, wsId, e.category);
  if (!p) return [];
  const amount = decAmount(e.amount_enc, of.claim(e));
  const after = monthTotal(db, wsId, e.employee_user_id, e.category, e.expense_date, SPENT, e.id) + amount;
  return [...(amount > p.perClaimMax ? (["claim"] as const) : []), ...(after > p.monthlyMax ? (["month"] as const) : [])];
}

/** A closed account's wallet is off the token's allowed list, so an approved claim could never be paid. */
export function refuseClosed(db: DB, wsId: string, e: ExpenseRow): void {
  const m = db.prepare("SELECT status FROM memberships WHERE workspace_id = ? AND user_id = ?").get(wsId, e.employee_user_id) as { status: string } | undefined;
  if (m?.status === "offboarded") throw new HTTPException(409, { message: "Reopen their account to pay this." });
}

/** The claim as approving it would leave it: in dollars, at the amount the approver typed. */
const pricedAt = (e: ExpenseRow, amount: string): ExpenseRow => ({ ...e, amount_enc: encAmount(parseAmount(amount), of.claim(e)), foreign_currency: null });

/** What approving a claim goes over right now. A category without limits counts as over: nothing else holds the amount back. */
function goesOver(db: DB, wsId: string, e: ExpenseRow) {
  const limits = limitsPassed(db, wsId, e);
  const caps = capsPassed(db, wsId, e, decAmount(e.amount_enc, of.claim(e)));
  return { limits, caps, any: limits.length > 0 || caps.length > 0 || !loadPolicy(db, wsId, e.category) || needsOwner(db, wsId, waiting(e)) };
}

/**
 * Letting a claim past a limit, a cap or the owner's amount takes the approver's wallet, not only their session: a copied
 * session could otherwise pay as much as is set aside. A sealed claim is signed for on chain instead.
 */
const signedOver = signed((c, b) => {
  const db = c.get("db");
  const wsId = c.req.param("ws")!;
  const e = db.prepare("SELECT * FROM expenses WHERE id = ? AND workspace_id = ? AND status = 'flagged'").get(c.req.param("id")!, wsId) as ExpenseRow | undefined;
  if (!e || e.employee_user_id === c.get("user").id || sealedClaim(db, e.id)) return null;
  const priced = e.foreign_currency ? (amountStr.safeParse(b.amount).success ? pricedAt(e, b.amount as string) : null) : e;
  // One a manager can't approve at all is refused by the route: there is nothing to sign.
  if (!priced || !goesOver(db, wsId, priced).any || (c.get("member").role !== "owner" && needsOwner(db, wsId, waiting(priced)))) return null;
  return `Approve and pay ${personIn(c, e.employee_user_id)?.name ?? "a member"} ${formatAmount(waiting(priced).amount!)} tUSDC for ${oneLine(e.vendor, 60)}`;
});

expenseRoutes.post("/workspaces/:ws/expenses/:id/approve", requireUser, requireMember("owner", "manager"), signedOver, async (c) => {
  const db = c.get("db");
  const e = loadExpense(db, c.req.param("ws"), c.req.param("id"));
  if (e.employee_user_id === c.get("user").id) throw new HTTPException(403, { message: "you cannot approve your own expense" });
  if (e.withdrawn_at) throw new HTTPException(409, { message: "this claim was withdrawn by the person who sent it" });
  if (e.policy_decision === "reject") throw new HTTPException(409, { message: "this claim was rejected when it was sent; the person who sent it can ask for a manager to look at it" });
  if (e.status !== "flagged") throw new HTTPException(409, { message: `expense is ${e.status}` });
  refuseClosed(db, c.req.param("ws"), e);
  const { note, amount } = await body(c, z.object({ note: z.string().max(200).optional(), amount: amountStr.optional() }));
  const wsId = c.req.param("ws");
  if (sealedClaim(db, e.id)) refuseForeignSealed(e);
  // Paying the receipt's number as dollars would over- or underpay, so the approver says what it is in USD.
  if (e.foreign_currency && !amount) throw new HTTPException(400, { message: `this receipt is in ${e.foreign_currency}; enter the amount in USD to approve it` });
  if (e.foreign_currency && parseAmount(amount!) <= 0n) throw new HTTPException(400, { message: "enter an amount above zero" });
  if (!e.foreign_currency && amount) throw new HTTPException(400, { message: "only a claim in another currency can have its amount changed" });
  const refuseManager = (r: ExpenseRow) => {
    if (c.get("member").role !== "owner" && needsOwner(db, wsId, waiting(r))) throw new HTTPException(403, { message: ownerOnlyText(db, wsId) });
  };
  refuseManager(amount ? pricedAt(e, amount) : e);
  await requireChainApproval(db, wsId, e.id);
  // What the approval goes over is worked out on the number that will be paid and what is approved by now, in the
  // same write transaction, so the log is right for claims that waited together too.
  tx(db, () => {
    const cur = loadExpense(db, wsId, e.id);
    if (cur.status !== "flagged") throw new HTTPException(409, { message: `expense is ${cur.status}` });
    if (amount) {
      cur.amount_enc = encAmount(parseAmount(amount), of.claim(cur));
      cur.foreign_currency = null;
    }
    refuseClosed(db, wsId, cur);
    // Again on what is approved by now: another part of the same bill may have been, a moment ago.
    refuseManager(cur);
    const { limits: overLimits, caps: overCaps, any: over } = goesOver(db, wsId, cur);
    // It was within them when it was asked for, and another approval went first.
    if (over && !c.get("confirmed") && !sealedClaim(db, e.id)) throw new HTTPException(409, { message: "this claim now goes over a limit; approve it again to confirm with your wallet" });
    if (amount) db.prepare("UPDATE expenses SET amount_enc = ?, foreign_currency = NULL WHERE id = ?").run(cur.amount_enc, e.id);
    db.prepare("UPDATE expenses SET status = 'approved', decided_by = ?, decision_reason = NULL, decision_reason_enc = ? WHERE id = ?").run(c.get("user").id, encText(note ?? "approved by supervisor", of.claimText(e, "reason")), e.id);
    appendAudit(db, wsId, actorOf(c), "expense.approved", e.id, { note: note ?? null, ...(amount ? { convertedFrom: e.foreign_currency } : {}), ...(overLimits.length ? { overLimits } : {}), ...(overCaps.length ? { overCaps } : {}) });
  });
  background(payExpense(db, c.req.param("ws"), e.id, actorOf(c)));
  return c.json({ ok: true });
});

expenseRoutes.post("/workspaces/:ws/expenses/:id/reject", requireUser, requireMember("owner", "manager"), async (c) => {
  const db = c.get("db");
  const e = loadExpense(db, c.req.param("ws"), c.req.param("id"));
  if (!["flagged", "approved", "failed"].includes(e.status)) throw new HTTPException(409, { message: `expense is ${e.status}` });
  const { reason } = await body(c, z.object({ reason: z.string().min(2).max(200) }));
  await requireNoChainApproval(db, c.req.param("ws"), e.id);
  if (await recordIfLanded(db, c.req.param("ws"), e.id, actorOf(c))) throw new HTTPException(409, { message: "this claim was already paid" });
  // Only from a state where no payment is under way: one may have started since the check above.
  const r = db
    .prepare("UPDATE expenses SET status = 'rejected', decided_by = ?, payment_error = NULL, decision_reason = NULL, decision_reason_enc = ? WHERE id = ? AND status IN ('flagged','approved','failed')")
    .run(c.get("user").id, encText(reason, of.claimText(e, "reason")), e.id);
  if (r.changes === 0) throw new HTTPException(409, { message: `expense is ${loadExpense(db, c.req.param("ws"), e.id).status}` });
  appendAudit(db, c.req.param("ws"), actorOf(c), "expense.rejected", e.id, { reason });
  // Notifications are stored readable, and a reason can quote the amount.
  notify(db, c.req.param("ws"), [e.employee_user_id], "expense", "Your expense was rejected. Open it to see why.", "/expenses");
  return c.json({ ok: true });
});

/**
 * The person who sent a claim takes it back, until somebody decides on it. It is kept, as withdrawn, and its receipt is
 * free to be claimed again; that claim then waits for a person (triedBefore).
 */
expenseRoutes.post("/workspaces/:ws/expenses/:id/withdraw", requireUser, rateLimit(LIMITS.submit, "user"), requireMember("owner", "manager", "employee"), async (c) => {
  const db = c.get("db");
  const wsId = c.req.param("ws");
  const e = ownClaim(c);
  const decided = () => new HTTPException(409, { message: "somebody has already decided on this claim, so it can't be withdrawn" });
  if (e.withdrawn_at) return c.json({ ok: true });
  if (e.status !== "flagged") throw decided();
  // With sealed claims on, the approval is signed on chain a moment before it is recorded here.
  await requireNoChainApproval(db, wsId, e.id).catch((err) => {
    throw err instanceof HTTPException ? decided() : err;
  });
  tx(db, () => {
    const r = db
      .prepare("UPDATE expenses SET status = 'rejected', withdrawn_at = ?, decided_by = NULL, file_sha256 = NULL, decision_reason = NULL, decision_reason_enc = ? WHERE id = ? AND status = 'flagged'")
      .run(now(), encText("Withdrawn by the person who sent it", of.claimText(e, "reason")), e.id);
    if (r.changes === 0) throw decided();
    appendAudit(db, wsId, actorOf(c), "expense.withdrawn", e.id, {});
  });
  return c.json({ ok: true });
});

/**
 * The person whose claim was turned down as personal or against the policy has a manager look at it. Nothing about the
 * claim changes but who decides: it can't be paid without that person. A claim turned down for anything else (a receipt
 * claimed already, a refund) stays turned down.
 */
expenseRoutes.post("/workspaces/:ws/expenses/:id/ask", requireUser, rateLimit(LIMITS.submit, "user"), requireMember("owner", "manager", "employee"), async (c) => {
  const db = c.get("db");
  const wsId = c.req.param("ws");
  const user = c.get("user");
  const { note } = await body(c, z.object({ note: z.string().trim().max(200).optional() }));
  if (c.get("member").onchain_status !== "registered") throw new HTTPException(409, { message: "finish wallet setup before claiming expenses" });
  const answer = tx(db, () => {
    const e = ownClaim(c);
    const before = checksOf(e);
    if (e.asked_at && e.status === "flagged") return { sealed: sealedClaim(db, e.id)?.status === "offered", summary: "A manager will look at it" };
    if (!canAsk({ ...e, checks: before })) throw new HTTPException(409, { message: e.status === "rejected" ? "this claim can't be sent to a manager; send a new one" : `expense is ${e.status}` });
    // It may have been claimed again since, by anyone: this must not become a second way to be paid for one receipt.
    const upload = e.upload_id ? (db.prepare("SELECT sha256 FROM uploads WHERE id = ?").get(e.upload_id) as { sha256: string } | undefined) : undefined;
    const holder = upload && (db.prepare("SELECT status FROM expenses WHERE workspace_id = ? AND file_sha256 = ?").get(wsId, upload.sha256) as { status: string } | undefined);
    if (holder && holder.status !== "rejected") throw new HTTPException(409, { message: "this receipt has been claimed again since" });
    const read = e.read_amount_enc ? { vendor: e.read_vendor, date: e.read_date, amount: decAmount(e.read_amount_enc, of.reading(e)) } : null;
    const typed = { vendor: e.vendor ?? "", date: e.expense_date, amount: decAmount(e.amount_enc, of.claim(e)) };
    const similar = findSimilarClaim(db, wsId, user.id, typed, read, upload?.sha256 ?? null, { invoiceNo: e.read_invoice_no ?? undefined, vendor: e.read_vendor });
    const over = needsOwner(db, wsId, waiting(e)) ? ownerOver(db, wsId) : null;
    const checks: Checks = [
      ...(note ? [{ rule: "asked", pass: false, severity: "soft" as const, detail: `Asked for a second look: "${note}"` }] : []),
      ...before
        .filter((k) => !(similar && k.rule === "possible_duplicate") && k.rule !== "owner_over")
        .map((k) => (k.rule === "company_policy" ? { ...k, severity: "soft" as const, detail: withoutAskHint(k.detail) } : k)),
      ...(similar ? [{ rule: "possible_duplicate", pass: false, severity: "soft" as const, detail: similarText(similar) }] : []),
      ...(over !== null ? [{ rule: "owner_over", pass: false, severity: "soft" as const, detail: ownerOnlyText(db, wsId).replace(/\.$/, "") }] : []),
    ];
    const summary = `Needs approval: ${checks.filter((k) => !k.pass && k.severity === "soft" && k.rule !== "auto_approve_threshold").map((k) => k.detail).join("; ")}`;
    db.prepare("UPDATE expenses SET status = 'flagged', policy_decision = 'needs_approval', asked_at = ?, file_sha256 = ?, policy_json = ?, policy_enc = ?, decision_reason = NULL, decision_reason_enc = ? WHERE id = ?").run(
      now(), upload && !holder ? upload.sha256 : null, NO_CHECKS, encText(JSON.stringify(checks), of.claimText(e, "checks")), encText(summary, of.claimText(e, "reason")), e.id,
    );
    appendAudit(db, wsId, actorOf(c), "expense.asked", e.id, {});
    const sealed = sealedAccount(db, wsId)?.status === "ready";
    if (sealed) db.prepare("INSERT INTO sealed_claims (expense_id, claim_id, status) VALUES (?, ?, 'offered')").run(e.id, newClaimId(user.stellar_address));
    else tellApprovers(db, wsId, waiting(e), memberName(c), "asked");
    return { sealed, summary: approversOf(db, wsId, waiting(e)).length ? "A manager will look at it" : NOBODY };
  });
  return c.json({ id: c.req.param("id"), ...answer });
});

/** Turned down by the check for personal spending and the policy, and by nothing else. */
function canAsk(e: { status: string; policy_decision: string; decided_by: string | null; withdrawn_at: string | null; checks: Checks }): boolean {
  const against = e.checks.filter((k) => !k.pass && k.severity === "hard");
  return e.status === "rejected" && e.policy_decision === "reject" && !e.decided_by && !e.withdrawn_at && against.length > 0 && against.every((k) => k.rule === "company_policy");
}

/** One of the caller's own claims; anybody else's is not found. */
function ownClaim(c: Context<AppEnv>): OwnClaim {
  const e = loadExpense(c.get("db"), c.req.param("ws")!, c.req.param("id")!) as OwnClaim;
  if (e.employee_user_id !== c.get("user").id) throw new HTTPException(404, { message: "expense not found" });
  return e;
}
interface OwnClaim extends ExpenseRow {
  policy_json: string; policy_enc: string | null; decided_by: string | null; upload_id: string | null;
  read_amount_enc: string | null; read_invoice_no: string | null;
}

const SEALED_NOT_DIRECT = "a sealed claim is paid through its contract; paying it from the treasury too would pay it twice";

/** The owner has just set money aside: pay the claims that were waiting for it now, rather than within a minute. */
expenseRoutes.post("/workspaces/:ws/expenses/pay-waiting", requireUser, requireMember("owner", "manager"), (c) => {
  background(payWaitingClaims(c.get("db"), c.req.param("ws")));
  return c.json({ started: true }, 202);
});

/** Retry an approved/failed payment through the expense operator. */
expenseRoutes.post("/workspaces/:ws/expenses/:id/pay", requireUser, requireMember("owner", "manager"), (c) => {
  const db = c.get("db");
  const e = loadExpense(db, c.req.param("ws"), c.req.param("id"));
  if (!["approved", "failed"].includes(e.status)) throw new HTTPException(409, { message: `expense is ${e.status}` });
  background(payExpense(db, c.req.param("ws"), e.id, actorOf(c)));
  return c.json({ started: true }, 202);
});

/**
 * The owner pays a claim from the treasury, in the browser. Step 1 claims it, so the operator or another tab can't pay
 * it at the same time. If an earlier payment turns out to have landed, that is recorded and the answer is "paid".
 */
expenseRoutes.post("/workspaces/:ws/expenses/:id/direct", requireUser, requireMember("owner"), async (c) => {
  const db = c.get("db");
  const wsId = c.req.param("ws");
  const e = loadExpense(db, wsId, c.req.param("id"));
  if (sealedClaim(db, e.id)) throw new HTTPException(409, { message: SEALED_NOT_DIRECT });
  if (!["approved", "failed"].includes(e.status)) throw new HTTPException(409, { message: `expense is ${e.status}` });
  if (await recordIfLanded(db, wsId, e.id, actorOf(c))) return c.json({ status: "paid" });
  payeeFor(db, wsId, e.id, e.employee_user_id); // refused now, not once the money has left
  const r = db.prepare("UPDATE expenses SET status = 'paying', paying_since = ?, paid_via = 'owner', pay_tries = NULL WHERE id = ? AND status IN ('approved','failed')").run(now(), e.id);
  if (r.changes === 0) throw new HTTPException(409, { message: `expense is ${loadExpense(db, wsId, e.id).status}` });
  return c.json({ status: "paying" });
});

/** Step 2, after signing and before sending: the transaction, so it can be looked up if the browser never comes back. */
expenseRoutes.post("/workspaces/:ws/expenses/:id/direct/sent", requireUser, requireMember("owner"), async (c) => {
  const db = c.get("db");
  const e = loadExpense(db, c.req.param("ws"), c.req.param("id"));
  if (e.status !== "paying" || e.paid_via !== "owner") throw new HTTPException(409, { message: `expense is ${e.status}` });
  noteSent(db, "expenses", e.id, "owner")(await body(c, sentTx));
  return c.json({ ok: true });
});

/** The payment didn't happen (declined, no balance, expired): the claim is payable again. */
expenseRoutes.post("/workspaces/:ws/expenses/:id/direct/failed", requireUser, requireMember("owner"), async (c) => {
  const db = c.get("db");
  const e = loadExpense(db, c.req.param("ws"), c.req.param("id"));
  const { error } = await body(c, z.object({ error: z.string().max(300) }));
  db.prepare("UPDATE expenses SET status = 'approved', payment_error = ? WHERE id = ? AND status = 'paying' AND paid_via = 'owner'").run(scrubAmounts(error), e.id);
  return c.json({ ok: true });
});

/** The owner paid it directly from the browser (owner-signed transfer); verify and record. */
expenseRoutes.post("/workspaces/:ws/expenses/:id/paid", requireUser, requireMember("owner"), async (c) => {
  const db = c.get("db");
  const ws = getWorkspace(db, c.req.param("ws"));
  const e = loadExpense(db, ws.id, c.req.param("id"));
  if (!["approved", "failed"].includes(e.status) && !(e.status === "paying" && e.paid_via === "owner")) throw new HTTPException(409, { message: `expense is ${e.status}` });
  if (sealedClaim(db, e.id)) throw new HTTPException(409, { message: SEALED_NOT_DIRECT });
  const { tx: hash } = await body(c, z.object({ tx: z.string() }));
  await checkOwnerPayment(db, ws.id, hash, "expenses", e.id);
  db.prepare("UPDATE expenses SET status = 'paid', tx_hash = ?, paid_via = 'owner', payment_error = NULL WHERE id = ?").run(hash, e.id);
  appendAudit(db, ws.id, actorOf(c), "expense.paid", e.id, { tx: hash, via: "owner" });
  notify(db, ws.id, [e.employee_user_id], "expense", "Your expense was reimbursed (confidential)", "/wallet");
  return c.json({ ok: true });
});

/** The approver was removed before their claim was paid, so the contract wants another approval. */
class ApprovalCancelled extends Error {}

/** `earlier`: an attempt before this one had already paid it. */
interface Paid { hash: string | null; via: string; earlier: boolean }

/** Pay a sealed claim through its contract, or find the payment an interrupted attempt had made. */
async function payClaim(db: DB, ws: WorkspaceRow, s: SealedClaimRow, to: string, amount: bigint, lastError: string | null): Promise<Paid> {
  const { status, tx } = await sealedPaid(db, ws, s.claim_id, lastError);
  if (status === "paid") return { hash: tx, via: "sealed-pay", earlier: true };
  // It was approved on chain when it was approved here (requireChainApproval); only removing the approver undoes that.
  if (status === "requested") throw new ApprovalCancelled("its approver was removed before it was paid, so it needs approval again");
  if (status !== "approved") throw new Error("this claim is not approved on chain");
  return { hash: await paySealed(db, ws, s, to, amount), via: "sealed-pay", earlier: false };
}

const viaOf = (by: "operator" | "owner") => (by === "owner" ? "owner" : "expense-operator");

async function payFromOperator(db: DB, ws: WorkspaceRow, id: string, to: string, amount: bigint): Promise<Paid> {
  const op = await operatorWallet(ws, "expense", db);
  // Checked once it is this payment's turn: an earlier attempt may have been waiting in the same queue.
  return withLock(op.address, async () => {
    const landed = await landedAttempt(db, ws.id, "expenses", id);
    if (landed) return { hash: landed.hash, via: viaOf(landed.by), earlier: true };
    return { hash: await op.payFromAllowance(ownerAddress(db, ws), to, amount, noteSent(db, "expenses", id)), via: viaOf("operator"), earlier: false };
  });
}

/** An unpaid claim whose last payment did land: mark it paid with that transaction. True if it was. */
export async function recordIfLanded(db: DB, wsId: string, id: string, actor: string): Promise<boolean> {
  const landed = await landedAttempt(db, wsId, "expenses", id);
  if (!landed) return false;
  const via = viaOf(landed.by);
  const r = db.prepare("UPDATE expenses SET status = 'paid', tx_hash = ?, paid_via = ?, payment_error = NULL WHERE id = ? AND status IN ('approved','failed')").run(landed.hash, via, id);
  if (r.changes) {
    appendAudit(db, wsId, actor, "expense.paid", id, { tx: landed.hash, via, found: "after a lost answer" });
    notify(db, wsId, [loadExpense(db, wsId, id).employee_user_id], "expense", "Your expense was reimbursed (confidential)", "/wallet");
  }
  return true;
}

/**
 * Reimburse through the expense operator's allowance, or the SealedPay contract for a sealed claim. A claim the allowance
 * doesn't cover stays approved: payWaitingClaims pays it once it does, or the owner pays it directly. One that failed
 * is marked failed, and payWaitingClaims (`again`) also tries it again after a while, once nothing sent can still land.
 * The try is counted before it starts, so one that is cut off (recoverInterruptedClaims) is tried again too, but not for ever.
 */
export async function payExpense(db: DB, wsId: string, id: string, actor: string, again = false): Promise<void> {
  const ws = getWorkspace(db, wsId);
  const before = db.prepare("SELECT paying_since, pay_tries FROM expenses WHERE id = ?").get(id) as { paying_since: string | null; pay_tries: number | null } | undefined;
  const since = now();
  const tries = (again ? (before?.pay_tries ?? 0) : 0) + 1; // a person pressing Retry starts the count again
  const claimed = db
    .prepare("UPDATE expenses SET status = 'paying', paying_since = ?, paid_via = NULL, pay_tries = ? WHERE id = ? AND status IN ('approved','failed')")
    .run(since, tries <= TRY_AGAIN_AFTER.length ? tries : null, id);
  if (claimed.changes === 0) return;
  const e = db.prepare("SELECT e.* FROM expenses e WHERE e.id = ?").get(id) as { id: string; amount_enc: string; employee_user_id: string; payment_error: string | null };
  const sealed = sealedClaim(db, id);
  let ready = false;
  try {
    if (ws.operators_status !== "ready") throw new Error(`expense operator not ready (${ws.operators_status})`);
    // Paid to the address pinned at submission, checked against the owner-approved wallet: never the live users row.
    const to = payeeFor(db, wsId, id, e.employee_user_id);
    const amount = decAmount(e.amount_enc, of.claim(e));
    ready = true;
    const { hash, via, earlier } = sealed ? await payClaim(db, ws, sealed, to, amount, e.payment_error) : await payFromOperator(db, ws, id, to, amount);
    // Paid by an attempt before this one: reports count it on that day, not on the day of this retry.
    db.prepare("UPDATE expenses SET status = 'paid', tx_hash = ?, paid_via = ?, payment_error = NULL, pay_tries = NULL, paying_since = COALESCE(?, paying_since) WHERE id = ?").run(hash, via, earlier ? (before?.paying_since ?? null) : null, id);
    appendAudit(db, wsId, actor, "expense.paid", id, { tx: hash, via, operator: publicKeyOf(ws.expense_operator_secret_enc) });
    notify(db, wsId, [e.employee_user_id], "expense", "Your expense was reimbursed (confidential)", "/wallet");
  } catch (err) {
    if (err instanceof ApprovalCancelled) {
      db.prepare("UPDATE expenses SET status = 'flagged', decided_by = NULL, decision_reason = NULL, decision_reason_enc = ?, payment_error = NULL, pay_tries = NULL WHERE id = ?").run(encText(err.message, of.claimText({ id }, "reason")), id);
      appendAudit(db, wsId, actor, "expense.approval_cancelled", id, {});
      notify(db, wsId, membersWithRole(db, wsId, "owner", "manager").filter((u) => u !== e.employee_user_id), "expense", `An expense needs approval again: ${err.message}`, "/expenses");
      return;
    }
    const { msg, stop: short } = operatorPaymentError(err, sealed ? "sealed claims" : "expense");
    // Most likely the network, so it is also tried again by itself: one noted as sent only once landedAttempt has found
    // that it can no longer land and dropped the note (payWaitingClaims leaves it alone until then). What the contract
    // refuses gets one more try: the allowance may have changed under the proof.
    const refused = /\bError\(\w+, /.test(msg);
    const left = ready && !short && tries <= (refused ? 1 : TRY_AGAIN_AFTER.length);
    // Allowance missing, short or expired: refused before anything was sent, so the claim stays approved and payable.
    // Other errors: mark failed for review. Only while the claim is still this try's: a server that hung long enough to be
    // given up on must not say "failed" over what a later try did.
    const mine = db
      .prepare("UPDATE expenses SET status = ?, payment_error = ?, pay_tries = ? WHERE id = ? AND status = 'paying' AND paying_since = ?")
      .run(short ? "approved" : "failed", msg, left ? tries : null, id, since);
    if (mine.changes === 0) return;
    // The tries are used up: from here on it waits for a person, so say so once. Not when the contract only refused the
    // same thing twice: the owner read that a minute ago.
    if (again && before?.pay_tries && ready && !short && !left && !(refused && msg === e.payment_error))
      notify(db, wsId, membersWithRole(db, wsId, "owner"), "expense", "An expense still isn't paid after several tries, and it won't be tried again by itself. Open Expenses to see why and pay it.", "/expenses");
    // The owner has been told: another try that fails says nothing more, unless it now lacks the money.
    if (again && (msg === e.payment_error || (before?.pay_tries && !short))) return;
    appendAudit(db, wsId, actor, "expense.payment_failed", id, { error: msg });
    notify(db, wsId, membersWithRole(db, wsId, "owner"), "expense", `Expense reimbursement waiting: ${msg}`, "/expenses");
  }
}

/** How long one round goes on starting payments, and how many companies it looks at: the next is a minute away. */
const PAY_FOR_MS = 45_000;
const COMPANIES_A_ROUND = 10;

/**
 * Up to 22 December 2026 a payment wasn't noted before it was sent, so one whose answer got lost may have landed without
 * a trace. Claims handed in before this day are paid only when a person pays them, never by payWaitingClaims.
 */
const PAID_BY_ITSELF_SINCE = "2026-12-23";

/** Minutes until a payment that failed is tried again. After the last one it waits for a person. */
const TRY_AGAIN_AFTER = [1, 5, 15, 60, 240];

const resting = (e: { status: string; pay_tries: number | null; paying_since: string | null }) =>
  e.status === "failed" && !!e.pay_tries && Date.now() - Date.parse(e.paying_since ?? "") < TRY_AGAIN_AFTER[e.pay_tries - 1]! * 60_000;

interface WaitingClaim {
  id: string;
  workspace_id: string;
  employee_user_id: string;
  amount_enc: string;
  status: string;
  pay_tries: number | null;
  paying_since: string | null;
  sealed: number;
}

/**
 * Pay the approved claims the allowance now covers: the oldest first, and a smaller one where the next is too large.
 * Runs every minute, and as soon as the owner has set money aside. Also tries again what failed
 * (TRY_AGAIN_AFTER). It never touches one with a payment still noted as sent: looking up a payment that may have landed is
 * settleLostPayments' job (payroll.ts). One approved before the company's wallets were ready is marked failed, so it
 * counts here too.
 */
export async function payWaitingClaims(db: DB, onlyWs?: string): Promise<void> {
  const found = db
    .prepare(
      `SELECT e.id, e.workspace_id, e.employee_user_id, e.amount_enc, e.status, e.pay_tries, e.paying_since, s.expense_id IS NOT NULL AS sealed FROM expenses e
       JOIN workspaces w ON w.id = e.workspace_id LEFT JOIN sealed_claims s ON s.expense_id = e.id
       WHERE (e.status = 'approved' OR (e.status = 'failed' AND (e.pay_tries IS NOT NULL OR e.payment_error LIKE 'expense operator not ready%')))
         AND e.sent_json IS NULL AND e.created_at >= '${PAID_BY_ITSELF_SINCE}' AND w.operators_status = 'ready'
         AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.workspace_id = e.workspace_id AND m.user_id = e.employee_user_id AND m.status = 'offboarded') ${onlyWs ? "AND e.workspace_id = ?" : ""} ORDER BY e.created_at, e.rowid`,
    )
    .all(...(onlyWs ? [onlyWs] : [])) as WaitingClaim[];
  const waiting = found.filter((w) => onlyWs || !resting(w)); // whoever has just set money aside doesn't wait for the next try
  // Half the round goes to the companies with the newest claims, so many old ones without money don't keep a new one
  // waiting. The other half starts at any of the rest, so none of them is left out for good.
  const all = [...new Set(waiting.map((w) => w.workspace_id).reverse())];
  const newest = all.slice(0, COMPANIES_A_ROUND / 2);
  const rest = all.slice(newest.length);
  const first = Math.floor(Math.random() * rest.length);
  const until = Date.now() + PAY_FOR_MS;
  for (const wsId of [...newest, ...rest.slice(first), ...rest.slice(0, first)].slice(0, COMPANIES_A_ROUND)) {
    try {
      const ws = getWorkspace(db, wsId);
      const left = new Map<number, bigint | null>(); // sealed claims have money of their own; null: not used in this round
      for (const e of waiting.filter((w) => w.workspace_id === wsId)) {
        if (Date.now() > until) return;
        let amount: bigint;
        try {
          amount = decAmount(e.amount_enc, of.claim(e));
        } catch (err) {
          console.error(`[claims] ${e.id}: its amount can't be read:`, scrubAmounts(errMsg(err))); // the others are still paid
          continue;
        }
        if (!left.has(e.sealed)) {
          left.set(e.sealed, null); // stands if it can't be read this time
          try {
            left.set(e.sealed, await setAside(db, ws, !!e.sealed));
          } catch (err) {
            console.error(`[claims] ${wsId}: what is set aside can't be read this time:`, scrubAmounts(errMsg(err)));
          }
        }
        const had = left.get(e.sealed) ?? null;
        if (had === null) continue;
        if (amount > had) continue;
        // Rounds overlap: one tried since the list was read keeps its rest, or waits for a person.
        const at = db.prepare("SELECT status, paying_since, sent_json FROM expenses WHERE id = ?").get(e.id) as { status: string; paying_since: string | null; sent_json: string | null };
        if (at.status !== e.status || at.paying_since !== e.paying_since || at.sent_json) continue;
        await payExpense(db, wsId, e.id, "expense-agent (money set aside)", true);
        const { status } = db.prepare("SELECT status FROM expenses WHERE id = ?").get(e.id) as { status: string };
        // 'paying': somebody else got to it first, and it uses the same money. Not paid: the rest waits for the next round.
        left.set(e.sealed, status === "paid" || status === "paying" ? had - amount : null);
      }
    } catch (e) {
      console.error(`[claims] ${wsId}: what is waiting couldn't be paid this time:`, scrubAmounts(errMsg(e)));
    }
  }
}

/**
 * Claims left 'paying' by a server that was cut off, or by an owner who closed the tab: marked failed, and the owner is
 * told. Nothing is sent from here. What the server was paying keeps its count of tries, so payWaitingClaims tries it
 * again; one noted as sent only once settleLostPayments has found that it can no longer land. What the owner was paying
 * from the treasury is theirs to finish. Returns how many there were.
 */
export function recoverInterruptedClaims(db: DB, cutoff: string, ownerCutoff: string): number {
  const ABANDONED = "status = 'paying' AND (paying_since IS NULL OR paying_since <= CASE paid_via WHEN 'owner' THEN ? ELSE ? END)";
  const found = db.prepare(`SELECT id, workspace_id, paid_via, pay_tries, created_at FROM expenses WHERE ${ABANDONED}`).all(ownerCutoff, cutoff) as {
    id: string;
    workspace_id: string;
    paid_via: string | null;
    pay_tries: number | null;
    created_at: string;
  }[];
  const error = "The payment was interrupted. Paying again first checks whether it went through.";
  let n = 0;
  for (const e of found) {
    const byItself = e.paid_via !== "owner" && !!e.pay_tries && e.created_at >= PAID_BY_ITSELF_SINCE;
    try {
      tx(db, () => {
        // Several servers look at the same moment: one of them marks it, and tells the owner.
        const r = db.prepare(`UPDATE expenses SET status = 'failed', payment_error = ? WHERE id = ? AND ${ABANDONED}`).run(error, e.id, ownerCutoff, cutoff);
        if (r.changes === 0) return;
        appendAudit(db, e.workspace_id, "payment-check", "expense.payment_failed", e.id, { error });
        const next = byItself ? "If it didn't go through, it's paid again by itself." : "Open Expenses to pay it again. Whether it went through is checked first.";
        notify(db, e.workspace_id, membersWithRole(db, e.workspace_id, "owner"), "expense", `An expense payment was cut off before it finished. ${next}`, "/expenses");
        n++;
      });
    } catch (err) {
      console.error(`[recover] ${e.id}: left for the next round:`, scrubAmounts(errMsg(err))); // the others are still looked at
    }
  }
  return n;
}

/** What the owner has set aside for claims and is still there. Nothing, once it has expired. */
async function setAside(db: DB, ws: WorkspaceRow, sealed: boolean): Promise<bigint> {
  const a = sealed ? await sealedAllowance(db, ws) : await (await operatorWallet(ws, "expense", db)).allowanceFrom(ownerAddress(db, ws));
  return a && a.status !== "expired" ? a.v : 0n;
}
