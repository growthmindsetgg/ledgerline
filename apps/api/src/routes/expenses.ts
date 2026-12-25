/**
 * Expenses: upload → AI extraction (proposal) → employee confirms → the
 * deterministic policy engine decides → supervisor approval when required →
 * confidential reimbursement.
 *
 * Who can move money here, and what stops them:
 * - The AI never decides or pays. It fills fields; evaluateExpense() decides.
 * - The server is the authority: at submit it re-reads its own stored extraction
 *   (never fields or flags from the client) and re-runs the policy.
 * - Only small claims are approved without a person: under 100 each and 300 a month per person to start with
 *   (DEFAULT_AUTO_UNDER, DEFAULT_AUTO_MONTH). The owner sets the first by category, the second for everyone.
 * - A field the employee typed or corrected is noted on the claim and doesn't hold it. Where a receipt is
 *   required, one whose amount nothing could read never auto-approves.
 * - Near-copies (same vendor, date and total) and receipts whose totals don't add
 *   up, that carry instructions, or that are refunds never auto-approve.
 * - Hard-limit failures are rejected and cannot be approved in-app; approval re-checks the
 *   per-claim and monthly limits, so claims waiting together cannot overshoot the month.
 * - Nobody approves their own claim.
 * - Payment goes through the expense operator's confidential allowance, which
 *   the owner sets on chain; the contract refuses anything beyond it.
 * - With sealed claims on (routes/sealed.ts), a claim a person must approve is
 *   paid through the SealedPay contract instead, which refuses it without that
 *   person's own signature over the amount.
 */
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { DEFAULT_AUTO_MONTH, billedToMatches, defaultAutoApprove, describeEdits, evaluateExpense, formatAmount, isCalendarDate, isHeic, isOwnVendor, newClaimId, parseAmount, vendorKey, vendorChange, type CategoryPolicy, type ExpenseClaim } from "@ledgerline/core";
import { aiMeter } from "../ai-usage.ts";
import { appendAudit } from "../audit.ts";
import { payeeFor, pinPayee } from "../approvals.ts";
import { actorOf, requireMember, requireUser, type AppEnv } from "../auth.ts";
import { withLock } from "../chain.ts";
import { decAmount, decrypt, encAmount, encText, of, scrubAmounts } from "../crypto.ts";
import { MAX_FILE_NAME, NO_CHECKS, NO_READING, now, textOf, tx, type DB } from "../db.ts";
import { CATEGORIES, extractReceipt, type Extraction } from "../extract.ts";
import { LIMITS, rateLimit } from "../ratelimit.ts";
import { keepReceipt, readReceipt } from "../receipt-files.ts";
import { checkOwnerPayment, landedAttempt, noteSent, sentTx } from "../sent-payments.ts";
import { paySealed, sealedAccount, sealedClaim, sealedPaid, type SealedClaimRow } from "../sealed-service.ts";
import { approvedName, background, body, membersWithRole, newId, notify, operatorPaymentError } from "../util.ts";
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
const amountStr = z.string().regex(/^\d+(\.\d{1,2})?$/, "amount like 42.50");

// ----- policies ----------------------------------------------------------------

function loadPolicy(db: DB, wsId: string, category: string): CategoryPolicy | null {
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

/** How much of one person's claims may be approved without a person in a month, across every category. */
function autoMonthMax(db: DB, wsId: string): bigint {
  const { auto_month_max_enc: v } = db.prepare("SELECT auto_month_max_enc FROM workspaces WHERE id = ?").get(wsId) as { auto_month_max_enc: string | null };
  return v ? decAmount(v, of.autoMonth({ id: wsId })) : DEFAULT_AUTO_MONTH;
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

/** The monthly total, and how much of it the caller has used: the claim form says when a manager will look. */
expenseRoutes.get("/workspaces/:ws/auto-approval", requireUser, requireMember(), (c) => {
  const db = c.get("db");
  return c.json({ monthMax: autoMonthMax(db, c.req.param("ws")).toString(), used: autoApprovedThisMonth(db, c.req.param("ws"), c.get("user").id).toString() });
});

expenseRoutes.put("/workspaces/:ws/auto-approval", requireUser, requireMember("owner"), async (c) => {
  const db = c.get("db");
  const id = c.req.param("ws");
  const b = await body(c, z.object({ monthMax: amountStr }));
  db.prepare("UPDATE workspaces SET auto_month_max_enc = ? WHERE id = ?").run(encAmount(parseAmount(b.monthMax), of.autoMonth({ id })), id);
  appendAudit(db, id, actorOf(c), "policy.updated", "automatic approvals", { monthlyMaxPerPerson: b.monthMax });
  return c.json({ ok: true });
});

expenseRoutes.get("/workspaces/:ws/expense-policies", requireUser, requireMember(), (c) => {
  const db = c.get("db");
  return c.json(
    CATEGORIES.map((cat) => loadPolicy(db, c.req.param("ws"), cat))
      .filter((p): p is CategoryPolicy => !!p)
      .map((p) => ({ category: p.category, perClaimMax: p.perClaimMax.toString(), monthlyMax: p.monthlyMax.toString(), receiptRequiredOver: p.receiptRequiredOver.toString(), autoApproveUnder: p.autoApproveUnder.toString() })),
  );
});

expenseRoutes.put("/workspaces/:ws/expense-policies/:category", requireUser, requireMember("owner"), async (c) => {
  const db = c.get("db");
  const cat = c.req.param("category");
  if (!(CATEGORIES as readonly string[]).includes(cat)) throw new HTTPException(400, { message: "unknown category" });
  const b = await body(c, z.object({ perClaimMax: amountStr, monthlyMax: amountStr, receiptRequiredOver: amountStr, autoApproveUnder: amountStr }));
  const v = Object.fromEntries(Object.entries(b).map(([k, s]) => [k, parseAmount(s)])) as Record<keyof typeof b, bigint>;
  if (v.autoApproveUnder > v.perClaimMax) throw new HTTPException(400, { message: "The amount approved automatically can't be more than the limit per claim." });
  if (v.perClaimMax > v.monthlyMax) throw new HTTPException(400, { message: "The limit per claim can't be more than the limit per month." });
  const at = { workspace_id: c.req.param("ws"), category: cat };
  db.prepare(
    `INSERT INTO expense_policies (workspace_id, category, per_claim_max_enc, monthly_max_enc, receipt_required_over_enc, auto_approve_under_enc)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, category) DO UPDATE SET per_claim_max_enc = excluded.per_claim_max_enc,
     monthly_max_enc = excluded.monthly_max_enc, receipt_required_over_enc = excluded.receipt_required_over_enc, auto_approve_under_enc = excluded.auto_approve_under_enc, auto_default = 0`,
  ).run(c.req.param("ws"), cat, encAmount(v.perClaimMax, of.limit(at, "claim")), encAmount(v.monthlyMax, of.limit(at, "month")), encAmount(v.receiptRequiredOver, of.limit(at, "receipt")), encAmount(v.autoApproveUnder, of.limit(at, "auto")));
  // Policy limits are configuration, not salaries: logged in full so the auditor can see what rules applied when.
  appendAudit(db, c.req.param("ws"), actorOf(c), "policy.updated", cat, b);
  return c.json({ ok: true });
});

// ----- extraction -----------------------------------------------------------------

expenseRoutes.post("/workspaces/:ws/expenses/extract", requireUser, rateLimit(LIMITS.extract, "user"), requireMember("owner", "manager", "employee"), bodyLimit({ maxSize: MAX_FORM, onError: tooBig }), async (c) => {
  const db = c.get("db");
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
  return c.json({ uploadId, sha256, duplicate, extraction });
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
 * Amounts are encrypted at rest, so candidates are selected by date and compared after decryption.
 */
interface Facts { vendor: string; date: string; amount: bigint }
interface ReadFacts { vendor: string | null; date: string; amount: bigint }
const sameFacts = (a: Facts, b: ReadFacts) => a.date === b.date && a.amount === b.amount && !!vendorKey(a.vendor) && vendorKey(a.vendor) === vendorKey(b.vendor ?? "");
/** Two readings of one receipt; a vendor the reader missed on either doesn't tell them apart. */
const sameReading = (a: ReadFacts, b: ReadFacts) => a.date === b.date && a.amount === b.amount && (!a.vendor || !b.vendor || vendorKey(a.vendor) === vendorKey(b.vendor));

function findSimilarClaim(db: DB, wsId: string, userId: string, typed: Facts, read: ReadFacts | null, sha256: string | null): ExpenseClaim["similarClaim"] {
  const dates = [typed.date, read?.date ?? typed.date];
  const rows = db
    .prepare(
      `SELECT id, employee_user_id, vendor, expense_date, amount_enc, read_vendor, read_date, read_amount_enc, file_sha256, status, created_at FROM expenses
       WHERE workspace_id = ? AND (expense_date IN (?, ?) OR read_date IN (?, ?) OR file_sha256 = ?) AND (status != 'rejected' OR decided_by IS NOT NULL) ORDER BY created_at`,
    )
    .all(wsId, ...dates, ...dates, sha256) as {
    id: string; employee_user_id: string; vendor: string | null; expense_date: string; amount_enc: string; read_vendor: string | null; read_date: string | null; read_amount_enc: string | null;
    file_sha256: string | null; status: string; created_at: string;
  }[];
  const hits = rows.filter((r) => {
    if (r.status === "rejected" && sha256 && r.file_sha256 === sha256) return true;
    const was: Facts = { vendor: r.vendor ?? "", date: r.expense_date, amount: decAmount(r.amount_enc, of.claim(r)) };
    const wasRead: ReadFacts | null = r.read_date && r.read_amount_enc ? { vendor: r.read_vendor, date: r.read_date, amount: decAmount(r.read_amount_enc, of.reading(r)) } : null;
    return sameFacts(typed, was) || (!!wasRead && sameFacts(typed, wasRead)) || (!!read && sameFacts(was, read)) || (!!read && !!wasRead && sameReading(read, wasRead));
  });
  const hit = hits.find((r) => r.employee_user_id === userId) ?? hits[0];
  return hit ? { submittedOn: hit.created_at.slice(0, 10), sameEmployee: hit.employee_user_id === userId, rejectedByReviewer: hit.status === "rejected" } : null;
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
  const readFacts: ReadFacts | null = read?.amount && read.date ? { vendor: read.vendor, date: read.date, amount: parseAmount(read.amount) } : null;
  // From the bytes at upload (a photo, scan or PDF); a typed .txt counts as pasted text. Older uploads: by name.
  const hasReceipt = !!upload && (ex?.receiptFile ?? upload.file_name !== "pasted-text.txt");
  // Text typed beside a file says nothing about what is on the file.
  const receiptUnread = !read?.amount || read.textFrom === "typed";
  // The claim carries the receipt's own number in another currency: nobody has said what it is in USD yet.
  const foreign = risk?.currency && ex?.amount && parseAmount(ex.amount) === amount ? risk.currency : null;
  const id = b.key ? `exp_${createHash("sha256").update(`${wsId}:${user.id}:${b.key}`).digest("hex").slice(0, 16)}` : newId("exp");

  // Lookups, decision and insert in one write transaction, so two near-identical claims submitted at once
  // cannot both pass the duplicate and monthly checks.
  const { result, status, sealed, again } = tx(db, () => {
    const had = b.key ? sentBefore(db, wsId, user.id, id) : null;
    if (had) return { ...had, again: true };
    const duplicate = !!upload && !!db.prepare("SELECT 1 FROM expenses WHERE workspace_id = ? AND file_sha256 = ? AND status != 'rejected'").get(wsId, upload.sha256);
    const similarClaim = findSimilarClaim(db, wsId, user.id, { vendor: b.vendor, date: b.date, amount }, readFacts, upload?.sha256 ?? null);
    const heldBefore = !!upload && !!db.prepare("SELECT 1 FROM expenses WHERE workspace_id = ? AND file_sha256 = ?").get(wsId, upload.sha256);

    // "failed" is approved but not yet paid (Retry pays it), so it counts as spent.
    const spent = monthTotal(db, wsId, user.id, b.category, b.date, SPENT);
    const pending = monthTotal(db, wsId, user.id, b.category, b.date, ["flagged"]);

    const unreceipted = monthTotal(db, wsId, user.id, b.category, b.date, [...SPENT, "flagged"], undefined, true);

    const result = evaluateExpense(
      {
        amount,
        category: b.category,
        hasReceipt,
        receiptUnread,
        confidence,
        duplicate,
        date: b.date,
        similarClaim,
        // Receipt flags come only from the server's stored extraction, never from the request body.
        totalsIssue: risk?.totalsIssue ?? null,
        receiptInstructions: !!risk?.instructions?.length,
        refund: !!risk?.refund,
        vendor: b.vendor,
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
        movedBudget: read ? movedBudget(db, wsId, user.id, read, { category: b.category, date: b.date, amount }) : null,
        // Uploads stored before the receipt screening existed carry no risk flags: a human checks those.
        readingDoubt: ex && !risk ? "this receipt was never screened" : (risk?.doubt ?? null),
        edits: read ? describeEdits(read, { vendor: b.vendor, amount: b.amount, date: b.date, category: b.category }) : undefined,
      },
      { policy: loadPolicy(db, wsId, b.category), spentThisMonth: spent, pendingThisMonth: pending, unreceiptedThisMonth: unreceipted, auto: { approvedThisMonth: autoApprovedThisMonth(db, wsId, user.id), monthMax: autoMonthMax(db, wsId) }, today: now().slice(0, 10) },
      (v) => formatAmount(v),
    );
    const status = result.decision === "reject" ? "rejected" : result.decision === "auto_approve" ? "approved" : "flagged";
    db.prepare(
      `INSERT INTO expenses (id, workspace_id, employee_user_id, file_name, file_sha256, vendor, expense_date, amount_enc, category, description_enc,
        ai_source, edited, policy_decision, ai_confidence, policy_json, policy_enc, status, decision_reason_enc, created_at, read_vendor, read_date, read_amount_enc, has_receipt, foreign_currency, upload_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      now(),
      readFacts?.vendor ?? null,
      readFacts?.date ?? null,
      readFacts ? encAmount(readFacts.amount, of.reading({ id })) : null,
      hasReceipt && !receiptUnread ? 1 : 0,
      foreign,
      b.uploadId ?? null,
    );
    // Fix the payout address now; payment never reads the live users row.
    pinPayee(db, id, user.stellar_address);
    appendAudit(db, wsId, actorOf(c), "expense.submitted", id, {
      category: b.category,
      aiSource: ex?.source ?? "manual",
      edited,
      decision: result.decision,
      failedChecks: result.checks.filter((k) => !k.pass && k.severity !== "note").map((k) => k.rule),
    });
    // A sealed claim reaches the reviewers once its claimant has signed it on chain.
    const sealed = status === "flagged" && sealedAccount(db, wsId)?.status === "ready";
    if (sealed) db.prepare("INSERT INTO sealed_claims (expense_id, claim_id, status) VALUES (?, ?, 'offered')").run(id, newClaimId(user.stellar_address));
    const reviewers = membersWithRole(db, wsId, "owner", "manager").filter((u) => u !== user.id);
    if (status === "flagged" && !sealed) notify(db, wsId, reviewers, "expense", `${joinedName} submitted an expense for review`, "/expenses");
    if (status === "approved") notify(db, wsId, membersWithRole(db, wsId, "owner").filter((u) => u !== user.id), "expense", `${joinedName}'s ${b.category} claim was within budget and was approved automatically`, "/expenses");
    if (status === "flagged" && !reviewers.length) result.summary += ". Nobody else here can approve it yet: invite a manager on the Team page";
    return { result, status, sealed, again: false };
  });
  if (status === "approved" && !again) background(payExpense(db, wsId, id, "expense-agent (policy auto-approval)"));
  return c.json({ id, status, decision: result.decision, summary: result.summary, checks: result.checks, sealed });
});

/** A claim that is already here, answered as it was the first time. Nothing is decided, told or paid again. */
function sentBefore(db: DB, wsId: string, userId: string, id: string) {
  const e = db.prepare("SELECT * FROM expenses WHERE id = ? AND workspace_id = ? AND employee_user_id = ?").get(id, wsId, userId) as (ListedClaim & { status: string; policy_decision: string }) | undefined;
  if (!e) return null;
  const result = {
    decision: e.policy_decision,
    summary: textOf(e.decision_reason, null, e.decision_reason_enc, of.claimText(e, "reason")) ?? "",
    checks: JSON.parse(textOf(e.policy_json, NO_CHECKS, e.policy_enc, of.claimText(e, "checks"))) as ReturnType<typeof evaluateExpense>["checks"],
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
    .all(...[whose, whose].flat()) as (ListedClaim & Record<string, unknown>)[];
  return c.json(
    rows.map(({ amount_enc, policy_json, policy_enc, description_enc, decision_reason_enc, ...r }) => ({
      ...r,
      amount: decAmount(amount_enc, of.claim(r)).toString(),
      checks: JSON.parse(textOf(policy_json, NO_CHECKS, policy_enc, of.claimText(r, "checks"))),
      description: textOf(r.description, null, description_enc, of.claimText(r, "description")),
      decision_reason: textOf(r.decision_reason, null, decision_reason_enc, of.claimText(r, "reason")),
      // Why a payment waits is between the owner and the company's money. Who claimed it only learns that it does.
      payment_error: own && r.payment_error ? "The owner will pay it." : r.payment_error,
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

/** Relabelling a receipt, or moving its month, must not open a second budget once its own is used up. */
function movedBudget(db: DB, wsId: string, userId: string, read: Extraction, sent: { category: string; date: string; amount: bigint }): string | null {
  // "other" is what the reader says when it found no category, so it is not a category to hold the claim to.
  const category = read.category === "other" ? sent.category : read.category;
  const date = read.date && isCalendarDate(read.date) ? read.date : sent.date;
  if (category === sent.category && date.slice(0, 7) === sent.date.slice(0, 7)) return null;
  const p = loadPolicy(db, wsId, category);
  if (!p || (sent.amount <= p.perClaimMax && monthTotal(db, wsId, userId, category, date, SPENT) + sent.amount <= p.monthlyMax)) return null;
  return `The receipt reads as ${category}, ${date.slice(0, 7)}, where this would be over the limit; it was claimed as ${sent.category}, ${sent.date.slice(0, 7)}`;
}

/** Statuses that count against the monthly limit: approved and owed, being paid, or paid. */
const SPENT = ["approved", "paying", "paid", "failed"];

/** Claims with no receipt anyone could read, and that no person has approved. Rows from before has_receipt existed say so by their file. */
const UNRECEIPTED = "COALESCE(has_receipt, file_name IS NOT NULL AND file_name != 'pasted-text.txt') = 0 AND decided_by IS NULL";

/** An employee's claims in one category and calendar month (of `date`) with one of `statuses`, summed. */
function monthTotal(db: DB, wsId: string, userId: string, category: string, date: string, statuses: string[], exceptId?: string, unreceiptedOnly = false): bigint {
  const rows = db
    .prepare(
      `SELECT id, employee_user_id, amount_enc FROM expenses WHERE workspace_id = ? AND employee_user_id = ? AND category = ? AND substr(expense_date, 1, 7) = ?
       AND status IN (${statuses.map(() => "?").join(",")}) AND id != ?${unreceiptedOnly ? ` AND ${UNRECEIPTED}` : ""}`,
    )
    .all(wsId, userId, category, date.slice(0, 7), ...statuses, exceptId ?? "") as { id: string; employee_user_id: string; amount_enc: string }[];
  return rows.reduce((s, r) => s + decAmount(r.amount_enc, of.claim(r)), 0n);
}

interface ExpenseRow { id: string; status: string; employee_user_id: string; policy_decision: string; amount_enc: string; category: string; expense_date: string; paid_via: string | null; foreign_currency: string | null }

export function loadExpense(db: DB, wsId: string, id: string): ExpenseRow {
  const e = db.prepare("SELECT * FROM expenses WHERE id = ? AND workspace_id = ?").get(id, wsId) as ExpenseRow | undefined;
  if (!e) throw new HTTPException(404, { message: "expense not found" });
  return e;
}

/** A sealed claim's amount is signed on chain, so nobody can correct it here. Throws 409 for one still in another currency. */
export function refuseForeignSealed(e: ExpenseRow): void {
  if (e.foreign_currency) throw new HTTPException(409, { message: `this claim is in ${e.foreign_currency} and its amount is already signed; reject it and ask for a new claim in USD` });
}

/** Would approving this claim now break its per-claim or monthly limit, or could it never be paid? Throws 409 if so. */
export function checkLimits(db: DB, wsId: string, e: ExpenseRow): void {
  refuseClosed(db, wsId, e);
  const p = loadPolicy(db, wsId, e.category);
  if (!p) return;
  const amount = decAmount(e.amount_enc, of.claim(e));
  if (amount > p.perClaimMax)
    throw new HTTPException(409, { message: `approving would pay ${formatAmount(amount)}, over the ${formatAmount(p.perClaimMax)} per-claim limit; reject it, or change the policy first` });
  const after = monthTotal(db, wsId, e.employee_user_id, e.category, e.expense_date, SPENT, e.id) + amount;
  if (after > p.monthlyMax)
    throw new HTTPException(409, { message: `approving would take this person's ${e.category} for the month to ${formatAmount(after)}, over the ${formatAmount(p.monthlyMax)} limit` });
}

/** A closed account's wallet is off the token's allowed list, so an approved claim could never be paid. */
function refuseClosed(db: DB, wsId: string, e: ExpenseRow): void {
  const m = db.prepare("SELECT status FROM memberships WHERE workspace_id = ? AND user_id = ?").get(wsId, e.employee_user_id) as { status: string } | undefined;
  if (m?.status === "offboarded") throw new HTTPException(409, { message: "Reopen their account to pay this." });
}

expenseRoutes.post("/workspaces/:ws/expenses/:id/approve", requireUser, requireMember("owner", "manager"), async (c) => {
  const db = c.get("db");
  const e = loadExpense(db, c.req.param("ws"), c.req.param("id"));
  if (e.employee_user_id === c.get("user").id) throw new HTTPException(403, { message: "you cannot approve your own expense" });
  if (e.policy_decision === "reject") throw new HTTPException(409, { message: "this claim broke a hard policy limit; change the policy first if it should be allowed" });
  if (e.status !== "flagged") throw new HTTPException(409, { message: `expense is ${e.status}` });
  refuseClosed(db, c.req.param("ws"), e);
  const { note, amount } = await body(c, z.object({ note: z.string().max(200).optional(), amount: amountStr.optional() }));
  const wsId = c.req.param("ws");
  if (sealedClaim(db, e.id)) refuseForeignSealed(e);
  // Paying the receipt's number as dollars would over- or underpay, so the approver says what it is in USD.
  if (e.foreign_currency && !amount) throw new HTTPException(400, { message: `this receipt is in ${e.foreign_currency}; enter the amount in USD to approve it` });
  if (e.foreign_currency && parseAmount(amount!) <= 0n) throw new HTTPException(400, { message: "enter an amount above zero" });
  if (!e.foreign_currency && amount) throw new HTTPException(400, { message: "only a claim in another currency can have its amount changed" });
  await requireChainApproval(db, wsId, e.id);
  // Re-check the limits on the number that will be paid, against what is approved now, in the same write
  // transaction as the approval: claims that each passed at submit cannot together overshoot the month.
  tx(db, () => {
    const cur = loadExpense(db, wsId, e.id);
    if (cur.status !== "flagged") throw new HTTPException(409, { message: `expense is ${cur.status}` });
    if (amount) cur.amount_enc = encAmount(parseAmount(amount), of.claim(cur));
    checkLimits(db, wsId, cur);
    if (amount) db.prepare("UPDATE expenses SET amount_enc = ?, foreign_currency = NULL WHERE id = ?").run(cur.amount_enc, e.id);
    db.prepare("UPDATE expenses SET status = 'approved', decided_by = ?, decision_reason = NULL, decision_reason_enc = ? WHERE id = ?").run(c.get("user").id, encText(note ?? "approved by supervisor", of.claimText(e, "reason")), e.id);
    appendAudit(db, wsId, actorOf(c), "expense.approved", e.id, { note: note ?? null, ...(amount ? { convertedFrom: e.foreign_currency } : {}) });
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
    .prepare("UPDATE expenses SET status = 'rejected', decided_by = ?, decision_reason = NULL, decision_reason_enc = ? WHERE id = ? AND status IN ('flagged','approved','failed')")
    .run(c.get("user").id, encText(reason, of.claimText(e, "reason")), e.id);
  if (r.changes === 0) throw new HTTPException(409, { message: `expense is ${loadExpense(db, c.req.param("ws"), e.id).status}` });
  appendAudit(db, c.req.param("ws"), actorOf(c), "expense.rejected", e.id, { reason });
  // Notifications are stored readable, and a reason can quote the amount.
  notify(db, c.req.param("ws"), [e.employee_user_id], "expense", "Your expense was rejected. Open it to see why.", "/expenses");
  return c.json({ ok: true });
});

const SEALED_NOT_DIRECT = "a sealed claim is paid through its contract; paying it from the treasury too would pay it twice";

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
  const r = db.prepare("UPDATE expenses SET status = 'paying', paying_since = ?, paid_via = 'owner' WHERE id = ? AND status IN ('approved','failed')").run(now(), e.id);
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

/** Reimburse through the expense operator's allowance, or the SealedPay contract for a sealed claim. Leaves the claim approved (owner can pay directly) if the allowance is short. */
export async function payExpense(db: DB, wsId: string, id: string, actor: string): Promise<void> {
  const ws = getWorkspace(db, wsId);
  const before = db.prepare("SELECT paying_since FROM expenses WHERE id = ?").get(id) as { paying_since: string | null } | undefined;
  const claimed = db.prepare("UPDATE expenses SET status = 'paying', paying_since = ?, paid_via = NULL WHERE id = ? AND status IN ('approved','failed')").run(now(), id);
  if (claimed.changes === 0) return;
  const e = db.prepare("SELECT e.* FROM expenses e WHERE e.id = ?").get(id) as { id: string; amount_enc: string; employee_user_id: string; payment_error: string | null };
  const sealed = sealedClaim(db, id);
  try {
    if (ws.operators_status !== "ready") throw new Error(`expense operator not ready (${ws.operators_status})`);
    // Paid to the address pinned at submission, checked against the owner-approved wallet: never the live users row.
    const to = payeeFor(db, wsId, id, e.employee_user_id);
    const amount = decAmount(e.amount_enc, of.claim(e));
    const { hash, via, earlier } = sealed ? await payClaim(db, ws, sealed, to, amount, e.payment_error) : await payFromOperator(db, ws, id, to, amount);
    // Paid by an attempt before this one: reports count it on that day, not on the day of this retry.
    db.prepare("UPDATE expenses SET status = 'paid', tx_hash = ?, paid_via = ?, payment_error = NULL, paying_since = COALESCE(?, paying_since) WHERE id = ?").run(hash, via, earlier ? (before?.paying_since ?? null) : null, id);
    appendAudit(db, wsId, actor, "expense.paid", id, { tx: hash, via, operator: publicKeyOf(ws.expense_operator_secret_enc) });
    notify(db, wsId, [e.employee_user_id], "expense", "Your expense was reimbursed (confidential)", "/wallet");
  } catch (err) {
    if (err instanceof ApprovalCancelled) {
      db.prepare("UPDATE expenses SET status = 'flagged', decided_by = NULL, decision_reason = NULL, decision_reason_enc = ?, payment_error = NULL WHERE id = ?").run(encText(err.message, of.claimText({ id }, "reason")), id);
      appendAudit(db, wsId, actor, "expense.approval_cancelled", id, {});
      notify(db, wsId, membersWithRole(db, wsId, "owner", "manager").filter((u) => u !== e.employee_user_id), "expense", `An expense needs approval again: ${err.message}`, "/expenses");
      return;
    }
    const { msg, stop: short } = operatorPaymentError(err, sealed ? "sealed claims" : "expense");
    // Allowance missing, short or expired: refused before anything was sent, so the claim stays approved and payable.
    // Other errors: mark failed for review.
    db.prepare("UPDATE expenses SET status = ?, payment_error = ? WHERE id = ?").run(short ? "approved" : "failed", msg, id);
    appendAudit(db, wsId, actor, "expense.payment_failed", id, { error: msg });
    notify(db, wsId, membersWithRole(db, wsId, "owner"), "expense", `Expense reimbursement waiting: ${msg}`, "/expenses");
  }
}
