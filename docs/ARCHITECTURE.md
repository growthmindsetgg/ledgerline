# Ledgerline architecture (as built)

This document describes what is in the repository, not plans. The planned modules that are not built are listed in [section 7](#7-integrated-vs-stubbed).

## 1. What runs where

```
 Browser (React 19 + Vite)                         Stellar testnet (protocol 30)
  ├─ person's Stellar key (localStorage, testnet)   ├─ tUSDC (classic asset + SAC; we issue it)
  ├─ confidential keys derived from it (SEP-53)     ├─ OZ confidential suite v0.8.0 (ddc327e):
  ├─ Proofs made in the tab (bb.js 0.87, COOP/COEP)   │    verifier · auditor registry · factory
  ├─ owner: deploys company token, pays, grants      │    → per company: compliant token + allowlist
  │   operator allowances                            └─ AuditAnchor, SealedPay, SIP, Lend (ours, Rust)
  ├─ auditor: decrypts every amount locally                ▲
  └─ REST + Bearer session (SEP-53 sign-in)                │ server keys: agent, two operators
          ▼                                                │
 API (Hono; Node 24 locally, 22 on Vercel) ────────────────┘
  ├─ auth (challenge signed with the Stellar key), RBAC per workspace
  ├─ payroll runs, scheduler, operator payments (capped on chain)
  ├─ expenses: extraction (Claude or rules) → deterministic policy → queue → payment
  ├─ hash-chained audit log, anchored on chain
  └─ SQLite file in data/, Turso on Vercel (amounts and the texts that quote them encrypted at rest, AES-256-GCM)
```

Packages:

| Path | Role |
| --- | --- |
| `packages/core` | Browser-safe library: network config, amounts, `ConfidentialWallet` (wraps the SDK), workspace helpers, expense policy engine, audit-chain hashing. `core/node` adds deployment and circuit loading. |
| `apps/api` | Hono API, scheduler, operator payments, audit anchoring. |
| `apps/web` | React app: onboarding, treasury, payroll, expenses, people, reports, audit. `/admin` (owner only) holds the testing tools: the specimen invoice checks, the browser self-test, and how the background jobs went, with the reason when one skipped its work, payments failed or a log can't be stamped. |
| `contracts/audit-anchor` | Soroban contract. |
| `contracts/sip` | Adjustable SIP contract (no admin, no upgrade). `contracts/sip-mock-feed` and `contracts/sip-mock-venue` are test-only mocks: a SEP-40 feed with simulated prices and a venue that can lie. See section 10. |
| `contracts/lend` | Lending pool behind Lend and Borrow on Invest (no admin, no upgrade). Spec: [LEND-SPEC.md](LEND-SPEC.md). |
| `contracts/wasm` | Prebuilt wasm for every contract, with SHA-256 sums, so nobody needs Rust to run the project. |
| `scripts/judge.ts` | Headless end-to-end run on testnet. |
| `scripts/deploy-testnet.ts` | Deploys the shared contracts (into `.local/` by default). |
| `scripts/sip-setup.ts`, `scripts/judge-sip.ts` | `pnpm sip:setup` sets up the SIP on testnet; `pnpm judge:sip` runs one honest buy and every refusal on chain. |

## 2. Keys and who holds them

| Key | Held by | Can do |
| --- | --- | --- |
| Each person's Stellar key | Their browser (`localStorage`; testnet demo) | Sign in; sign their own transactions. Their confidential keys are derived from it with a SEP-53 signature and never leave the browser. |
| Company owner | Owner's browser | Token admin and policy admin. Pays from the treasury. Grants and revokes operator allowances. |
| Workspace auditor key | Created in the owner's browser; given to the auditor inside the invite link fragment (`#k=…`, never sent to the server) | Decrypts every amount on that company's token. Fixed when each account registers. |
| Agent (per workspace) | API, encrypted at rest | Allowlist manager (adds and removes members), audit anchor writer. Cannot move funds. |
| Payroll operator, expense operator (per workspace) | API, encrypted at rest | Spend only from the confidential allowance the owner grants, until it runs out or expires. The token contract enforces both. |
| Fee account (per workspace) | API, encrypted at rest. Holds only XLM and no role on any contract. | Pays the network fees and account reserves of the company's managers and employees. Cannot move funds or change the allowlist. |
| Deployer, issuer | Whoever deployed the shared contracts (`.local/secrets.json` on a fresh clone) | Auditor registry manager; testnet faucet for tUSDC. |
| SIP keeper | API (env `LEDGERLINE_SIP_KEEPER_SECRET`, or `.local/sip-<name>-secrets.json` locally). Holds only XLM. | Calls `execute` on due plans. Can only run a due buy on the employee's own signed terms, or not run it. |
| Liquidity account | API (env `LEDGERLINE_SIP_LIQUIDITY_SECRET`, or the same local file). Holds test tUSDC and test assets. | Trades the test pools back to the simulated prices, and closes unsafe loans in the lending pool. |
| SIP feed updaters A and B | API (env `LEDGERLINE_SIP_FEED_A_SECRET`, `LEDGERLINE_SIP_FEED_B_SECRET`) | Write the simulated prices of the two mock feeds. Separate keys, so one stolen key cannot move both feeds; the contract refuses a buy when they differ by more than 1%. |

The server never holds a key that can spend the treasury directly.

### Network fees paid by the company

Managers and employees need no XLM. Code: `packages/core/src/sponsor.ts` (what may be signed, shared by both sides) and `apps/api/src/sponsor.ts`.

- **Joining.** Once the owner approves their wallet, the API returns a transaction that opens the person's account with 0 XLM and lets it hold tUSDC, with the reserves in the fee account's name. The person's device checks that it does nothing else, then signs and sends it. People joining at once take turns, because two such transactions can't share a sequence number.
- **Everything after.** The person signs as usual, and the API wraps the signed transaction in a fee bump. That signature covers that one transaction and can't change it. `ConfidentialWallet` does this in its signer, so no other code knows about it.
- **When the company won't pay** (a limit, an empty account, the API down), someone who holds XLM pays their own fee as before. Someone who doesn't is told why.
- **Owners pay their own fees.** Their account has to exist before the company does.

## 3. Key decisions

**D1. Payroll is scheduled off chain and paid by a human or a capped operator.** A confidential transfer needs a proof made with the sender's keys, so no contract can pay salaries on a timer. Two paths exist:
- The owner pays from the treasury, with one proof per payslip made in their browser.
- The payroll operator pays from an allowance the owner granted with `set_spender`. The chain caps the total and stops at expiry.
- With sealed claims and pay on, the owner approves a run instead (`routes/pay-approval.ts`): one `approve_payroll` call holds every payee and hidden amount, and the SealedPay contract pays each payslip once. Its id is worked out from the owner, the person and the month (`payslipId`), so the contract refuses a second regular payslip for the same month. A payslip that is approved, or may be being signed, is never paid another way.
- Extra pay for one person is a run with one payslip, so it takes the same paths. A deduction lowers that person's next regular payslip, prepared or not; if that run is discarded it waits for the next one (`POST /payroll/one-person`).

**D2. The AI cannot bypass limits.** Three layers enforce this:
1. Claude only proposes fields. The deterministic policy engine (`packages/core/src/policy.ts`) decides:
   - Hard rules reject: personal spending or something the company's policy forbids (as Claude read it), duplicate receipt, non-positive amount.
   - Soft rules send the claim to a human: over the category's per-claim or monthly limit, over the person's weekly or monthly cap, no receipt file where required, a likely duplicate, an amount above the printed total, totals that don't add up, another currency, a date outside the policy window, an invoice number already claimed, one bill claimed in parts, a shop name that looks made up, no category policy.
   - A claim above the automatic amount for its category, or past the person's monthly automatic total, goes to a human. By default the automatic amount is the category's whole per-claim limit and there is no monthly total, so a claim within budget that passes the checks is approved without a manager. The owner can lower the one and set the other.
   - Anything else is approved. Edited or hand-entered details are recorded on the claim as a note.
   - Nobody approves their own claim. Above the owner's amount (`owner_over_enc`), only the owner approves (`claim-review.ts`).
   - The claimant can withdraw a claim nobody has decided on (`POST …/expenses/:id/withdraw`: status `rejected` with `withdrawn_at`), or have a manager look at one turned down only by the work and policy check (`POST …/expenses/:id/ask`).
2. An auto-approved claim is paid by the expense operator, which can only spend its on-chain allowance.
3. A shortfall leaves the claim approved and unpaid, with the reason shown. It is never partly paid.

**D3. Accountability without leaking amounts.**
- Every sensitive action appends an audit event: `hash = sha256(prev_hash ‖ canonical_json(event))`.
- A job anchors the head on chain through `AuditAnchor`. The Audit page reads the last stamp from the contract in the browser, recalculates the log and compares them. This covers entries up to the stamped one. Before the job registers a log it asks the contract who holds that place, and a stamp whose answer was lost is found again on chain. If another key took the place first, the job stops trying, Testing tools says so, and the log itself keeps working.
- Each payment row stores its tx hash. The auditor view decrypts the on-chain amounts in the browser and matches each against the app's books: every payment on record, from `GET /api/workspaces/:ws/books` (owner, managers and auditor).

**D4. Offboarding takes two steps.** The token's compliance hooks check the allowlist on withdrawals as well as transfers, so a removed account can no longer cash out. `scripts/judge.ts` shows the contract refusing both.
1. Offboard: the member leaves payroll and loses all app actions but keeps read access and stays allowlisted, so they can unwrap their balance. The owner is shown first which payslips and claims of theirs are still unpaid (`GET /api/workspaces/:ws/members/:userId/unpaid`, owner only).
2. Close account: the agent removes them from the allowlist.

**D5. Plaintext in the backend is stated, not hidden.** Salaries, claim amounts, policy limits, what was read on receipts, and a claim's checks, description and decision reason are stored encrypted with a server key (`LEDGERLINE_DATA_KEY`, or a generated `.secrets/data-key`). This lets dashboards and reports work. Anyone with the database and that key can read them.

## 4. What the chain shows

- **Hidden:** confidential balances and transfer amounts (payroll, reimbursements, operator payments).
- **Public:** sender and receiver addresses, timing, and the amounts of wraps (deposits) and unwraps (withdrawals).
- **Readable by the auditor:** every amount on the company token. The public RPC keeps events for about 7 days, so the server copies each company's events to its own database about every half hour. They hold what is already public on chain, and each browser still checks the balance it rebuilds against the chain. Events the network had already dropped before a company's copy began can't be recovered.

## 5. Data model

SQLite tables (see `apps/api/src/db.ts`):

- users, user_sessions (a keyed hash of each token, never the token; deleted once they have ended, at the next sign-in), sign_in_challenges (several pending per address)
- workspaces (encrypted agent and operator keys, schedule and its time zone), memberships (role, status, on-chain status, the name they joined under), invites, workspace_drafts (the encrypted keys of a company being set up; refused and deleted after 7 days if nobody finished it)
- employees (salary encrypted), payroll_runs, payroll_items (tx hash per payslip), pay_deductions (what comes off one person's next payslip, amount and reason encrypted)
- spending_roles (role caps, encrypted; a person's own caps and role are on memberships, the start days on workspaces)
- expense_policies (limits encrypted), uploads (SHA-256 per receipt, and what was read on it, encrypted), receipt_files (the receipt itself, encrypted; if never claimed, deleted at the next upload once a day old), expenses (policy checks, description and decision reason, encrypted; payment error without figures; tx hash)
- Every encrypted amount is sealed to its own row (`of` in `apps/api/src/crypto.ts`): a salary to its person and wallet, a payslip to its payee. Copied elsewhere, it doesn't open. Databases from before this are sealed once when opened (`seal-amounts.ts`), and older code can't read them afterwards. Texts that quote amounts are sealed the same way; old ones are converted when the database is opened (`sealOldTexts` in `apps/api/src/db.ts`), and older code then shows those claims without their checks, description and reason.
- action_challenges (what a wallet is asked to confirm, single use), pay_requests (pay a manager asked for, encrypted), company_policies (each version of the written expense policy, encrypted)
- subscriptions, audit_events (hash chain, anchor tx), notifications
- lend_borrowers, lend_scans: who has borrowed from the lending pool (addresses only) and how far its events were read. What they owe is read from the chain every time.
- sip_plans, sip_runs: caches for the Invest screen (plan ids the keeper has seen, the last skip reason, buy transaction hashes). The SIP contract is the record of every plan. Each round the keeper looks for every plan number it has no row for, newest first, at most 50 a round.

## 6. Failure handling

| Failure | Behaviour |
| --- | --- |
| Operator allowance missing, short or expired | Refused before anything is sent. Expense stays approved and is paid by itself once enough money is set aside (by the payroll cron, or at once through `POST /api/workspaces/:ws/expenses/pay-waiting`, owner or manager; a claim from before 23 December 2026 only when a person pays it); payroll stops and tells the owner, and whoever pressed Pay, once: what to do, and how many people are not paid yet. |
| Contract refusal (replay, revoked allowance, not allowlisted) | Simulation fails, nothing lands, the item is marked failed with the reason. One notice for the run tells the owner who is not paid yet, and the person whose payment failed hears once that their pay isn't confirmed yet. An expense is tried once more a minute later, in case the allowance changed while its proof was being made. |
| An expense payment fails (usually the network doesn't answer) | Marked failed and the owner is told once. Tried again after 1, 5, 15, 60 and 240 minutes, then the owner is told that it waits for a person. One that may have been sent is looked up first, by the transaction noted before it was sent: it is recorded if it landed, and tried again only once it can no longer land. |
| The network is too busy to answer (`queue full`, 429, 503) | A read, or the preparation of a transaction not yet signed, is asked again after 1 and 3 seconds (`whenNotBusy` in `packages/core/src/tx.ts`). Sending a transaction is never repeated this way. |
| API restart mid-payment | Local server: on start, items left "paying" are marked for review; a retry looks up the transaction noted before it was sent, and pays again only if that one can no longer land. Vercel: the payroll cron marks only items claimed more than 20 minutes ago, longer than any function can run (5 minutes for those the owner pays from the browser). The owner is told about each expense that was cut off, and one the server was paying is tried again by itself like any other failed payment; one the owner was paying from the treasury waits for them. The payroll job then carries on with a run that was cut off, if the operator was paying it and it was last tried within a day; otherwise it tells the owner how many people are left. A payday that stopped before its first payment is carried on with once, after 20 minutes. A payment the SealedPay contract made whose answer was lost is recorded by the same job. |
| Two server instances acting for one account (Vercel) | A lease row per Stellar account in `locks`; the second waits up to 2 minutes, then reports the account busy. Audit appends retry on a sequence conflict; transactions start with `BEGIN IMMEDIATE`. |
| Duplicate receipt | SHA-256 per workspace; hard reject. |
| Background task failure | Logged and recorded in the database. A process-level handler keeps one failed payment from taking the server down. |
| Claude unavailable or refuses | Falls back to the rule-based parser. Images then need manual entry and go to a human. |
| Owner-signed payment reported by the browser | The API fetches the tx from the chain and checks that it succeeded, was sent by the owner, called the workspace token and paid that person. The amount is encrypted, so the auditor view checks it. |

## 7. Integrated vs stubbed

| Module | Status |
| --- | --- |
| Workspaces, roles (owner, manager, employee, auditor), invites, two-step offboarding | Built |
| Treasury: faucet, wrap, unwrap, operator allowances | Built, on chain |
| Confidential payroll: salaries, runs, owner-signed and operator payments, monthly schedule | Built, on chain |
| Expenses: extraction, policy, review queue, confidential reimbursement | Built, on chain |
| Audit log with on-chain anchor; auditor decryption | Built, on chain |
| Reports, CSV export (`GET /api/workspaces/:ws/reports/ledger.csv`; `?month=YYYY-MM` for one month; new columns are only ever added at the end), subscriptions tracker | Built (off chain) |
| Adjustable SIP (recurring buys) | Built, on testnet, with test assets and simulated prices. Section 10. |
| Buy, sell, lend, borrow (Invest) | Built, on testnet, with test assets and simulated prices. Lend and Borrow need the pool from `pnpm sip:setup`, which the live site has. |
| Partner lending or yield | **Not integrated.** `GET /api/modules` returns each interface; no partner protocol is called. |

## 8. Hosting on Vercel

The live site (https://ledgerline-stellar.vercel.app) runs the same API code as one Vercel Node function (`apps/api/src/vercel.ts`, built by `scripts/build-vercel.ts`), next to the static web app.

| Long-running server (`pnpm dev:api`) | Vercel |
| --- | --- |
| `node:sqlite` file | Turso (libSQL) through its synchronous driver, behind the same small interface (`db.ts`) |
| Deploys its own contracts on first start | Reads the deployment and admin keys from environment variables; refuses to deploy on a cold start |
| `withLock` queue per account, in process | The same queue plus a lease per account in the database |
| Fire-and-forget payments | `waitUntil`, so the function stays alive until the payment settles (max 800 s) |
| `setInterval` scheduler, anchor job, SIP keeper, unsafe loans and contract upkeep | Vercel crons: payroll every minute, anchor every 5 minutes, SIP keeper and unsafe loans every 2 minutes, contract upkeep every hour, guarded by `CRON_SECRET` |
| bb.js parameters in `~/.bb-crs` | Shipped with the function and copied to `/tmp` on a cold start. Browsers get the same two files from our own site (`/bbjs/crs`, see `apps/web/scripts/copy-bbjs.mjs`), not from Aztec's server |

Measured on the live site (17 Dec 2026): a server-side register proof takes about 2.5 s cold and 1.2 s warm on one vCPU (231 MB). The browser self-test (then at `/lab`, now on `/admin`) completed in 106 s. A full company setup, an operator-paid expense, an operator-paid payroll run and cron anchoring were run in a browser against it.

## 9. Spike results (17 Dec 2026)

- **S1, own deployment:** passed. All six contracts were built from OZ v0.8.0 and AuditAnchor and deployed to testnet (`deployments/testnet.json`). The underlying asset is tUSDC, which we issue so the faucet works for everyone; Circle testnet USDC is not used.
- **S2, Node proving on Windows:** passed. The full cycle runs against testnet.
- **S3, capped operator:** passed. Spend within the allowance works. Over-allowance replay is refused (3506), revoked is refused (3504), expired is refused (3505).
- **S5, browser proving:** passed. Register takes about 8 to 10 s, transfer about 15 s, withdraw about 14 s, with `crossOriginIsolated` on.
- **S4, smart-account holder:** not attempted. Holders are G-accounts.

## 10. Adjustable SIP

An employee's recurring buy of a test asset from their own public tUSDC. Spec and decisions: [SIP-SPEC.md](SIP-SPEC.md). Everything is on testnet: the assets (`tGOLDTEST`, `tSILVERTEST`, `tSTOCKTEST`) are issued by Ledgerline and their prices are **simulated**.

```
 Employee's browser                          Stellar testnet
  ├─ Withdraw: private balance to public tUSDC   ├─ SIP contract (ours; no admin, no upgrade)
  ├─ changeTrust for the test asset              │    venue = Soroswap router (fixed)
  ├─ tUSDC.approve(SIP, cap, expiry ≤ ~180 days)  │    feeds = mock feed A, mock feed B (fixed)
  └─ create / update / skip_next / pause /        │    assets = the three test assets (fixed)
     resume / cancel, signed by the employee      ├─ Soroswap pools tUSDC/asset (funded by us)
                                                  └─ mock SEP-40 feeds A and B
 API keeper (cron every 2 min) ──────────────────▶   1. set_prices on A and B (simulated, separate keys)
                                                     2. quote(id), then execute(id) for due plans
```

- **One run of `execute`:** check the plan is active, started and not ended; work out the period number and refuse if it was used or skipped; mark it used; read both feeds (fresh within 10 minutes, within 1% of each other); `min_out` = amount at the lower price less slippage, rounded up, and at least what `max_price` allows; pull exactly the amount with `transfer_from`; authorize only the one nested tUSDC transfer to the Soroswap pair; swap with the SIP contract as recipient; forward everything that arrived to the employee and refund any unspent input; measure the employee's balance change and fail if it is under `min_out`; fail if anything is left in the contract. A failure undoes the whole run.
- **Two SIP instances.** The app's instance is fixed to the Soroswap router. A second instance, fixed to the mock venue and two feeds only the judge script writes, exists for `pnpm judge:sip`'s attacks (moved feeds, a lying venue), so attacks never touch the live feeds.
- **Who sees what.** The buy is public on chain: amount spent, asset and recipient. The employer has no function in the contract and no API route shows anyone else's plans.
- **What is cached.** `sip_plans` and `sip_runs` speed up the Invest screen. Terms, status and totals are read from the contract each time.
- **Known limits.** Soroswap testnet has no arbitrage, so every buy moves its pool away from the simulated price for good; the pools hold 400,000 tUSDC each, so a 25 tUSDC buy moves one by under 0.01%. If both feeds are wrong in the same way, a buy happens at a bad price; the loss is limited to one period's amount per plan.
- **Schedule changes.** The contract counts the period of the last buy as used under a new schedule only if that buy falls inside it. So an owner who signs a new `start_at` later than their last buy can make the next buy due at once. Only the owner can do this, within their own allowance. The Invest screen never does it: a new frequency starts at the last buy, so the next buy is one new period later. That also restarts the yearly step-up count from the last buy.
