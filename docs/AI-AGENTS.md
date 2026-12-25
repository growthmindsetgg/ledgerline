# Automated agents: what they can do and how they are limited

Ledgerline uses AI for two jobs, reading receipts and checking claims, beside the automated actors below. None of them can move the company's money beyond a limit the owner set, or an employee's beyond what that employee signed, and the AI can reject a claim or send it to a manager, but never approve or pay one. This page lists exactly what each one can do, every limit that applies today, and the operating model we recommend before real money is involved.

## The actors

| Actor | What it is | What it can do | What it cannot do |
|---|---|---|---|
| **Receipt reader** (AI) | Claude (`claude-opus-5-5`, effort low, structured output) when credentials are set; otherwise a rule-based text parser. Code: `apps/api/src/extract.ts` | Propose vendor, amount, date, category and description for a receipt | Approve, reject or pay anything. Its output only pre-fills a form the employee confirms |
| **Policy reader** (AI) | The same model checks that a claim is for work and compares it with the company's own written policy, if it has one. Code: `apps/api/src/company-policy.ts` | Allow a claim, quoting the rule; turn it down as personal, or as forbidden, quoting the rule; or leave it to a manager | Approve, pay or lift a limit. With a policy, "allowed" or "forbidden" without a rule that is really in it goes to a manager, and so does a claim it couldn't check |
| **Expense policy** | Deterministic code, no model calls. Code: `packages/core/src/policy.ts` | Decide reject, needs approval, or auto-approve, from the owner's numbers and the policy reader's answer | Be influenced by receipt text directly: it only sees amounts, dates, flags, confidence and that answer |
| **Expense operator** | A server-held Stellar key per company | Pay approved claims from the confidential allowance the owner granted it on chain | Spend past the allowance, after it expires or is revoked, or to anyone off the company allowlist. The token contract enforces all of this |
| **Payroll operator** | A second server-held key per company | Pay payroll runs (manually triggered, or on the schedule when the owner turns auto-pay on) from its own allowance | Same on-chain limits as the expense operator |
| **Workspace agent** | A third server-held key per company | Add and remove people on the company allowlist; write audit-log anchors | Move funds of any kind |
| **Fee account** | A server-held key per company, holding only XLM. Code: `apps/api/src/sponsor.ts` | Pay network fees and open accounts for managers and employees, within the daily limits in [SECURITY.md](SECURITY.md) | Move tUSDC or change the allowlist: it has no role on any contract |
| **Recurring-buy keeper** | One key for the whole site, holding only XLM, and two price-feed keys. Code: `apps/api/src/sip.ts` | Run an employee's buy when it is due, on the terms they signed; write the simulated prices | Buy early, more, or anything else: the contract refuses |
| **Liquidity account** | One server-held key for the whole site. Code: `apps/api/src/sip.ts`, `loans.ts` | Trade the test pools back to the simulated prices; close unsafe loans | Spend anything but its own test money, or close a safe loan |
| **Contract upkeep** | An hourly job that uses the deployer key. Code: `apps/api/src/keepalive.ts` | Pay to restore contracts and extend their storage | The job does nothing else on chain. The key itself has the roles listed in [SECURITY.md](SECURITY.md) |

Five schedules drive the automatic paths: payroll (every minute; it then pays claims that were waiting for money and tries failed ones again), the audit anchor (every 5 minutes, which also saves each company's chain events), recurring buys and unsafe loans (every 2 minutes each) and contract upkeep (every hour). On Vercel they are crons that must present `CRON_SECRET`.

## Limits in force today

**AI scope**
- The model returns only the fields in a fixed schema. Receipt content is treated as untrusted data; the system prompt tells it to ignore instructions written on receipts.
- A non-USD currency, a total the reader couldn't confirm, a refund hint, or a claim above the printed total goes to a person. A field the employee typed or corrected is noted on the claim and doesn't hold it.
- Every claim is checked for being a work expense. Personal spending, and what the policy forbids, is rejected when the claim names no specific work reason; with one, such as a client or a team event, a manager decides. With a written policy, a claim no rule clearly allows goes to a manager.
- A claim the AI couldn't check (no answer, or over its daily budget) goes to a manager. With the AI turned off, that holds only for a company with a written policy; without one, only the numbers decide.
- A claim like one the AI rejected goes to a manager, whatever the AI says this time: rewording it can't get it paid, and a wrong rejection isn't final. Its sender can also choose **Ask a manager**: the claim goes to a person as it is, with what the AI said and, if they wrote one, their reason. That works only for a claim turned down as personal or against the policy, never for a receipt claimed twice, a refund or zero, and not once the same receipt has been claimed again. Claims under "miscellaneous" are never paid without a manager.
- Turn the AI off entirely with `LEDGERLINE_AI=off`; the rule parser takes over. The live site has used Claude since 24 December 2026, so receipts there, photos and text, are sent to Anthropic.
- Uploads are capped at 4 MB, because Vercel refuses requests over 4.5 MB. The web app shrinks larger photos before sending them.
- One receipt can't keep the server busy: the text is read to 20,000 characters and 2,000 a line, the adding-up has a fixed limit, and a PDF is read in a thread of its own with about 20 seconds and 512 MB. A receipt over a limit goes to a person. PDFs are read one at a time, and the account that has had the least reading time goes first; one that waited over a minute is not opened, says so, and also goes to a person.

**AI spend cap**
- Each company gets a daily budget of Claude tokens (input + output, counted from `response.usage`, per UTC day): `AI_DAILY_TOKEN_CAP`, default 200,000, roughly 40 to 100 receipts depending on image size. Code: `apps/api/src/ai-usage.ts`.
- Past the budget, Claude is not called. The rule parser reads the receipt (typed text and digital PDFs; a photo comes back empty for the employee to fill in), the extraction carries `fallback: "daily_cap"` and a note saying why, and the claim records `rules` as its source. Where a receipt is required, a photo nothing could read goes to a person.
- Each call sets 10,000 tokens aside before it starts and is corrected to its real size afterwards, so receipts sent at the same moment can't all pass the check. It is still a soft cap: the last calls that start under it can pass it by their own size. `AI_DAILY_TOKEN_CAP=0` stops every Claude call.

**Rate limits**
- Counted in the database (Vercel keeps no memory between calls), per fixed window, keyed by a keyed hash of the IP or user id, never the value itself. On Vercel the IP comes from the header Vercel writes. On the plain server it is the address of the connection, and the header counts only with `LEDGERLINE_TRUST_PROXY=1`. Code: `apps/api/src/ratelimit.ts`. Over the limit the API answers 429 with `Retry-After` and "Too many requests, try again in N minutes."

| Route | Key | Limit |
|---|---|---|
| Sign-in challenge, sign-in verify (counted separately) | IP | 60 each per 10 minutes |
| Read a receipt (`POST /expenses/extract`) or run the invoice check on the Admin page (`POST /admin/invoice-check`), counted together | user | 30 per 10 minutes |
| Submit a claim (`POST /expenses`) | user | 30 per 10 minutes |
| Workspace draft (funds a fresh account from Friendbot) | IP and user | 30 per hour per IP, 10 per hour per user |
| Create a workspace | user | 10 per hour |
| Cover a network fee (`POST /sponsor/cover`) | user | 60 per 10 minutes, and the daily XLM limits in SECURITY.md |
| Open an account (`POST /sponsor/setup`) | user | 20 per hour |
| Test-dollar faucet | IP | 30 per hour |
| Auditor key | IP | 30 per hour |
| Read saved chain events | IP | 300 per 10 minutes |
| Look up a teammate's address | user | 20 per hour |

- Why these numbers: the one-click "Set up a test company for me" flow signs in 3 people and makes 1 draft and 1 workspace, so a room of judges on one network can run it ten times in 10 minutes. The public live test on `/proof` signs nobody in and only uses the faucet, and `pnpm judge` does not call the API. The API test suite signs in more often than that from one address, so its sign-in helper starts the count afresh each time.

**Approval requirements**
- Rejected outright, and can't be approved in the app: personal spending, what the company's policy forbids, duplicate receipt, non-positive amount.
- Soft failures need an owner or manager: over the category's per-claim or monthly maximum, however small the claim, over the person's weekly or monthly cap, no receipt file where required, a required receipt whose amount couldn't be read, a likely duplicate, an invoice number already claimed, one bill claimed in parts to stay under a limit (the automatic one included), a shop name, typed or printed, that looks made up, an amount above the receipt's total, totals that don't add up, a vendor that isn't the one on the receipt, small claims without a receipt that add up over the month, an owner's own claim, another currency (the approver enters the amount in USD), someone else's bill, text aimed at the reviewer, a reading the reader doubts (a voided or unpaid bill, a quote, a day that doesn't exist, text hidden in a PDF), a date, typed or printed, older than 90 days or in the future, a receipt that reads as another category or month whose budget is used up, no policy for the category, or at or above the automatic limit if the owner set one below the per-claim maximum.
- Above an amount the owner sets (2,000 in a new company; companies from before 25 December 2026 have none until they set one), only the owner can approve, with a wallet signature. It is checked again on the dollar amount being approved, and bills from one shop for one day count together. The owner's own claims go to a manager at any amount.
- Whoever sent a claim can withdraw it until somebody decides. A claim like it, for the same day, then waits for a person, so taking claims back and changing them is no way to find what gets through.
- An approver sees which limits a claim goes over, signs for it with their wallet, and the audit log keeps them with the approval. What an operator can pay in total is still capped by its on-chain allowance.
- Weekly and monthly caps (`packages/core/src/caps.ts`, `apps/api/src/spending-caps.ts`):
  - Each employee and manager has both, across all categories: their own if the owner set one, otherwise their spending role's. Standard roles: Employee 1,000 a week and 3,000 a month, Manager 2,500 and 7,500. Owners have none; someone else always checks their claims.
  - Used so far = claims approved, being paid, paid or failed, by the time they were sent. Waiting and rejected ones don't count. Reaching the cap exactly is within it. A claim in another currency counts once a person has entered its amount.
  - Checked in the same write transaction that saves the claim, so two claims sent together can't both slip under. Over either cap, the claim is never approved automatically; a manager or another owner decides, and the decision and reason are kept.
  - Weeks start on Monday and months on the 1st in the payday time zone (UTC if none) unless the owner changes the days. Only the owner changes caps, and each change is in the audit log (`caps.updated`).
- Nobody can approve their own claim. By default every claim within the per-claim and monthly limits is approved automatically when nothing looks wrong. The owner can set a lower amount per category, or "Never", and a monthly total per person across all categories, counted by when the claim was sent.

**Spending caps**
- Each operator can spend only from a confidential allowance the owner grants with an expiry (default 30 days). Revoking returns the unspent balance at once.
- A compromised server can at most spend what remains of the two allowances, and only to allowlisted accounts (the server's own key manages that list, so it is no second limit). A company that approves its pay runs on chain (sealed claims and pay) needs no payroll allowance at all. With sealed claims on, claims that a person approves use a third allowance it cannot spend by itself: once a claim is filed and signed, the server cannot change its amount or payee. It could still try to substitute a different claim or approver, which the approver's and owner's full-address checks are there to catch. The SealedPay contract is not audited ([SECURITY.md](SECURITY.md#sealed-claims-what-a-hacked-server-can-and-cannot-do)).
- If an allowance is short or expired, nothing is sent: the claim stays approved, and is paid by itself once enough money is set aside. Until then the owner can also pay it from the treasury (a sealed claim is paid only through its contract).
- If a payment fails, usually because the network didn't answer, the claim is marked failed, the owner is told, and it is tried again after 1, 5, 15, 60 and 240 minutes (once only, if a contract refused it). One that was already sent is looked up on Stellar first, and tried again only once it can no longer go through. The same goes for a payment the server was cut off in the middle of: after 20 minutes the owner is told, and it counts as one of those tries. When the tries are used up, the owner is told once more and a person decides.
- Neither happens to claims handed in before 23 December 2026: they wait until a person pays them. Versions up to 22 December didn't note a payment before sending it, so one of those claims may have been paid without the app knowing.

**What can still happen without a person**
- An employee's claims within budget are paid automatically. The bounds are each person's weekly and monthly caps, each category's per-claim and monthly limits, and the expense operator's remaining allowance. A receipt file is required above 25 (always, for lodging, software, equipment and other) and duplicates are refused. A receipt whose amount couldn't be read, which is every photo when there is no AI key, goes to a person where a receipt is required. A plausible fabricated receipt would be paid, up to those limits. This is why the owner should set amounts they are content to pay unseen, size the allowance small, and look over what was approved automatically.

**Logging**
- Every approval, payment, policy change, invite, schedule change and offboarding goes into a hash-chained audit log; the log head is anchored on Stellar. Each payment records which actor paid and the transaction hash. Ledgerline writes no salary, payment or claim amount to it, and hides every number in the notes and reasons people type; the full text stays on the claim, encrypted. A changed policy limit is logged in full, on purpose, so the auditor sees which rules applied when. People are named as they were when they joined, which is the name the owner approved, always followed by their address. Signing in later under another name changes nothing in the log.
- Each claim stores whether its fields came from Claude or the rules, whether the employee edited them, the confidence and every policy check with its result.
- AI usage log: every Claude call writes a row (table `ai_usage`) with the company, time, model, input and output tokens, latency and outcome: `ok`, `refused` (the model declined; the rules read it), `error` (the call failed or its answer was cut short; the rules read it. A call that is still running, or whose server stopped, also shows as an error, with 10,000 tokens) or `fallback` (skipped by the daily cap). It never holds receipt content, file names, vendors or amounts. Without Claude credentials no call is made and nothing is logged. The owner reads the day's usage at `GET /api/workspaces/:ws/admin/ai-usage`: tokens used against the cap, calls by outcome, and the day's calls.

## Gaps to close before production

Done:
1. **Rate limits.** Per IP on sign-in (60 per 10 minutes each for challenge and verify), per user on receipt reading (the invoice check counts as one) and claim submission (30 per 10 minutes each), per user and IP on workspace creation (10 per hour per user, drafts also 30 per hour per IP), and the faucet (30 per hour per IP). See "Rate limits" above. Still worth adding in production: a limit at the edge (Vercel Firewall or a WAF) in front of these, since the per-route counts cost a database write each.
2. **AI spend cap.** `AI_DAILY_TOKEN_CAP` tokens per company per UTC day (default 200,000); past it the rule parser takes over. See "AI spend cap" above.
3. **AI usage log.** One `ai_usage` row per Claude call with model, tokens, latency and outcome, no receipt content; the owner reads it at `GET /api/workspaces/:ws/admin/ai-usage`.
4. **Alerts.** Email and Telegram alerts are built (docs/ALERTS.md), never with amounts. Failed payroll and expense payments alert. Not yet alerted: an allowance nearly used up, or a spike in auto-approvals.

Not built yet:

5. **Key custody.** Operator keys are encrypted with one server data key. In production, move them to a KMS or HSM and rotate them.

## Recommended operating model

**Default posture: everything off until the owner turns it on.**
- New companies start with no operator allowances, so nothing can be paid automatically until the owner grants one (the one-click test company on /demo grants a 100 tUSDC expense allowance for 30 days, as a demo). Each company starts with the automatic amount equal to each category's per-claim limit, and with no monthly total per person (`packages/core/src/policy.ts`). A production build should seed every threshold at 0 and let the owner opt in.
- Allowances: size each to one cycle (one month of payroll, about two weeks of expected claims), with an expiry no longer than the cycle. Re-grant each cycle rather than granting large, long allowances.
- Auto-approve only low-value, high-volume categories (meals, office), with a threshold well under the per-claim maximum.

**Always requires a person**
- Any claim that fails a soft check, any claim above the auto-approve amount, policy changes, treasury payments, allowance grants and revocations, offboarding, and payroll auto-pay being switched on.

**Monitoring**
- Weekly: the owner or auditor reviews auto-approved claims and the audit log, and the auditor reconciles decrypted payments to the books (the Audit page does this).
- Continuous: alerts from the list above. The stamped log head is compared with the log whenever somebody opens the Audit page, not continuously.
- Kill switches, in order of reach: revoke an operator's allowance (stops all its payments at once, on chain; approved claims then wait, and are paid if money is set aside again); set the category threshold to 0 (stops auto-approval); set `LEDGERLINE_AI=off` or `AI_DAILY_TOKEN_CAP=0` (stops all model calls).
