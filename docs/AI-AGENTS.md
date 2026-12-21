# Automated agents: what they can do and how they are limited

Ledgerline has one AI component and four automated actors. None of them can move money beyond a limit the owner set, and the AI cannot decide anything. This page lists exactly what each one can do, every limit that applies today, and the operating model we recommend before real money is involved.

## The actors

| Actor | What it is | What it can do | What it cannot do |
|---|---|---|---|
| **Receipt reader** (AI) | Claude (`claude-opus-5-5`, effort low, structured output) when credentials are set; otherwise a rule-based text parser. Code: `apps/api/src/extract.ts` | Propose vendor, amount, date, category and description for a receipt | Approve, reject or pay anything. Its output only pre-fills a form the employee confirms |
| **Expense policy** | Deterministic code, no model calls. Code: `packages/core/src/policy.ts` (17 tests) | Decide reject, needs approval, or auto-approve, from the owner's numbers | Be influenced by receipt text: it only sees amounts, dates, flags and confidence |
| **Expense operator** | A server-held Stellar key per company | Pay approved claims from the confidential allowance the owner granted it on chain | Spend past the allowance, after it expires or is revoked, or to anyone off the company allowlist. The token contract enforces all of this |
| **Payroll operator** | A second server-held key per company | Pay payroll runs (manually triggered, or on the schedule when the owner turns auto-pay on) from its own allowance | Same on-chain limits as the expense operator |
| **Workspace agent** | A third server-held key per company | Add and remove people on the company allowlist; write audit-log anchors | Move funds of any kind |

Two schedulers drive the automatic paths: the payroll tick (every minute) and the audit anchor (every 5 minutes). On Vercel they are crons that must present `CRON_SECRET`.

## Limits in force today

**AI scope**
- The model returns only the fields in a fixed schema. Receipt content is treated as untrusted data; the system prompt tells it to ignore instructions written on receipts.
- Confidence below 0.8, a missing field, a non-USD currency or any field the employee edited sends the claim to a person.
- Turn the AI off entirely with `LEDGERLINE_AI=off`; the rule parser takes over. The live demo runs without Claude.
- Uploads are capped at 8 MB.

**Approval requirements**
- Hard limits reject outright and cannot be approved in the app: over the per-claim maximum, over the monthly maximum, duplicate receipt, non-positive amount.
- Soft failures need an owner or manager: no receipt file where required, date older than 90 days or in the future, low confidence, no policy for the category, or at or above the auto-approve amount.
- Nobody can approve their own claim. Auto-approve can be disabled per category by setting its threshold to 0, and the threshold can never exceed the per-claim maximum.

**Spending caps**
- Each operator can spend only from a confidential allowance the owner grants with an expiry (default 30 days). Revoking returns the unspent balance at once.
- A compromised server can at most spend what remains of the two allowances, and only to allowlisted accounts. With sealed claims on, claims that a person approves use a third allowance it cannot spend by itself ([SECURITY.md](SECURITY.md#sealed-claims-what-a-hacked-server-can-and-cannot-do)).
- If an allowance is short or expired, nothing is sent: the claim stays approved and the owner can pay it from the treasury.

**What can still happen without a person**
- An employee can submit claims under the auto-approve amount that pass every check and get paid automatically, up to the monthly category maximum (with the seeded travel policy: up to 99.99 per claim, 4,000 a month). The only other bound is the expense operator's remaining allowance. A receipt file is required above 25 in most categories, and duplicates are refused, but a plausible fabricated receipt under the threshold would be paid. This is why the owner should size the allowance small and review auto-approved claims.

**Logging**
- Every approval, payment, policy change, invite, schedule change and offboarding goes into a hash-chained audit log; the log head is anchored on Stellar. Each payment records which actor paid and the transaction hash.
- Each claim stores whether its fields came from Claude or the rules, whether the employee edited them, the confidence and every policy check with its result. The model name is not stored.

## Gaps to close before production

These are not built yet:
1. **Rate limits.** Only the faucet is limited (30 calls an hour per IP). Other routes have no per-user or per-IP limit. Add one at the edge and per route, tighter on claim submission and sign-in.
2. **AI spend cap.** There is no per-company budget for Claude calls. Count tokens per workspace per day from `response.usage` and stop calling Claude (fall back to the rule parser) past a set amount.
3. **AI usage log.** Claude calls are not logged with token counts, latency or model name. Log them per workspace, without receipt content.
4. **Alerts.** Email and Telegram alerts are built (docs/ALERTS.md), never with amounts. Failed payroll and expense payments alert. Not yet alerted: an allowance nearly used up, or a spike in auto-approvals.
5. **Key custody.** Operator keys are encrypted with one server data key. In production, move them to a KMS or HSM and rotate them.

## Recommended operating model

**Default posture: everything off until the owner turns it on.**
- New companies start with no operator allowances, so nothing can be paid automatically until the owner grants one. Today each company is seeded with small auto-approve thresholds (meals 50, travel 100, software 60, office 40; lodging, equipment and other at 0) in `apps/api/src/routes/workspaces.ts`. A production build should seed every threshold at 0 and let the owner opt in.
- Allowances: size each to one cycle (one month of payroll, about two weeks of expected small claims), with an expiry no longer than the cycle. Re-grant each cycle rather than granting large, long allowances.
- Auto-approve only low-value, high-volume categories (meals, office), with a threshold well under the per-claim maximum.

**Always requires a person**
- Any claim that fails a soft check, any claim above the auto-approve amount, policy changes, treasury payments, allowance grants and revocations, offboarding, and payroll auto-pay being switched on.

**Monitoring**
- Weekly: the owner or auditor reviews auto-approved claims and the audit log, and the auditor reconciles decrypted payments to the books (the Audit page does this).
- Continuous: alerts from the list above, and a check that the anchored log head matches the server's log.
- Kill switches, in order of reach: revoke an operator's allowance (stops all its payments at once, on chain); set the category threshold to 0 (stops auto-approval); set `LEDGERLINE_AI=off` (stops all model calls).
