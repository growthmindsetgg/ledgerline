# Alerts: email and Telegram

Ledgerline can tell the team, outside the app, when payroll runs and other key
events happen. Email goes through [Resend](https://resend.com) and Telegram
through a bot. Both are optional, and both are off until their environment
variables are set. The in-app bell (`notifications`) works as before.

## Privacy rule: no amounts, ever

The product promises that amounts stay private: the chain shows who was paid,
never how much. Alerts keep that promise. An alert says
"Payroll for December was paid to 4 people", never the sum.

- Messages are built only from allowlisted fields: names, counts, period
  labels, categories, policy rule names, dates and roles. Amounts, salaries,
  balances and policy limits are never read.
- Free text is never copied into an alert. That covers reject reasons, approval
  notes and raw payment errors, because they can quote an
  amount. Failures are reduced to a fixed phrase such as
  "not enough money is set aside for automatic payments".
- A final scrub replaces anything shaped like a money figure (`$480.00`,
  `1,234.56`, `12 USDC`) with `[amount hidden]`, in case a vendor or workspace
  name carries one.
- Email and Telegram are third parties. Even without amounts, they learn
  names, workspace names and the timing of payroll. If that matters, use only
  the in-app bell.

## Architecture

```
route -> appendAudit (audit.ts)
            |-- audit_events row (hash-chained, as before)
            `-- enqueueAlert (alerts.ts) -> alert_outbox rows, one per channel and recipient
                                            (same transaction: a rolled-back event never alerts)

after the response -> flushAlerts -> Resend  POST https://api.resend.com/emails
                                  `-> Telegram POST https://api.telegram.org/bot<token>/sendMessage
```

- **Hook point.** Every significant action already calls `appendAudit`. The
  alert is queued right there, so routes need no changes and new event kinds
  only need a message in `messageFor` (`apps/api/src/alerts.ts`).
- **Durable outbox.** `alert_outbox` is a new table (`CREATE TABLE IF NOT
  EXISTS`; no existing table changes). Each row is one delivery: a channel and
  a recipient. If Telegram fails, the emails are not sent twice. A `dedupe_key`
  makes "payroll paid" fire once per run and limits failure pings to one per
  run every 15 minutes.
- **Flush.** After a request's response is built, middleware in `app.ts` calls
  `kickAlerts`. Alerts queued by background work (operator payroll and
  reimbursements) start their own flush as well.
  - Each flush sends at most 10 rows within about 3 s, with a 2.5 s timeout on
    each call.
  - It drains the whole outbox, not only the current request's rows.
  - A lease on the `locks` table stops two server instances sending the same row.
- **Vercel vs. local.** On Vercel a function is frozen once it returns, so a
  bare `fetch` after the response would be dropped. The flush is registered
  with `waitUntil` (from `@vercel/functions`, as `background()` in `util.ts`
  already does), so the response is not delayed and the function stays alive
  until the flush settles. The long-running local server simply lets the
  promise run. Every instance also checks once a minute for leftover or retry
  rows. The payroll cron (every minute) and the anchor cron (every 5 minutes)
  go through the same middleware, so that check runs even when nobody is using
  the app.
- **Retries.** Each attempt is counted before sending. Failures back off
  1, 2, 4 and 8 minutes, and delivery stops after 5 attempts. `last_error`
  holds a short message such as `HTTP 429: Too Many Requests` or
  `network error`. It never holds the URL, which contains the bot token, and
  never holds a key.
- **Failures never reach the user.** Enqueue and flush catch everything. A
  broken alert setup cannot fail a payroll run or an expense claim.

## Events

| Audit kind | Alert |
| --- | --- |
| `payroll.run_created` | Payroll prepared for _period_ for _N_ people |
| `payroll.item_paid` (last unpaid item) | Payroll for _period_ was paid to _N_ people; payments sealed on chain |
| `payroll.item_failed` | A payroll payment for _period_ failed: _reason_; _x_ of _N_ paid so far |
| `payroll.schedule_set` | Next payroll date; automatic payment on/off |
| `employee.created` / `employee.updated` | Person added to payroll / payroll details changed (field names only) |
| `pay.requested` | A manager asked the owner to set someone's pay (no amount) |
| `ownership.changed` | Security: something on Stellar changed who controls the company |
| `policy.updated` | Expense policy for _category_ changed (limits not included) |
| `caps.updated` | Spending caps changed: a role, a person or the periods (amounts not included) |
| `expense.submitted` | Claim uploaded: auto-approved, flagged for review, or rejected by policy; over-budget claims say so in the subject |
| `expense.approved` / `rejected` / `paid` / `payment_failed` | Claim decision, reimbursement, or reimbursement waiting |
| `expense.asked` | A manager is asked to look at a claim the AI rejected |
| `expense.withdrawn` | Claim taken back before anyone decided |
| `expense.approval_cancelled` | Claim needs approval again: its approver was removed before it was paid |
| `workspace.created` | Workspace created |
| `invite.accepted` | Member joined as _role_ |
| `member.approved` | Wallet approved to receive payments |
| `member.offboarded` / `member.closed` | Member offboarded / account closed |
| `member.reopened` | Closed account reopened so the person can cash out |
| `report.exported` | Ledger report exported |
| any kind matching `*.address_*`, `*.wallet_*`, `*.payout_*`, `*address_change*` | Security: payout address change requested / changed |

Any kind not listed here, such as `member.allowlisted` or `subscription.*`,
does not alert. Nothing in the API emits an address-change event yet. The
mapping is ready for one, for example `member.address_change_requested`.

Example messages:

- **Acme Studio: Payroll paid: December 2026.** Payroll for December 2026 was
  paid to 4 people. Every payment is sealed on chain: the ledger shows who was
  paid, never how much. https://ledgerline-stellar.vercel.app/payroll
- **Acme Studio: Over-budget expense claim needs review.** Eli uploaded an
  expense claim (travel, Hotel Lisboa). It needs a reviewer: over the per-claim
  limit, receipt missing. https://ledgerline-stellar.vercel.app/expenses
- **Acme Studio: Payroll payment failed: January 2027.** A payroll payment for
  January 2027 failed: not enough money is set aside for automatic payments. 2 of 5 paid so far.
  Set more money aside on the Treasury page, then pay again from the Payroll page. https://ledgerline-stellar.vercel.app/treasury

## Environment variables

Recipients come only from the environment. None are in the source, and the
repository is public.

| Variable | Meaning |
| --- | --- |
| `RESEND_API_KEY` | Resend API key (`re_...`). Secret. |
| `ALERT_EMAIL_FROM` | Sender, e.g. `Ledgerline Alerts <alerts@yourdomain.com>`, on a domain verified in Resend |
| `ALERT_EMAILS` | Comma-separated recipients; each gets its own copy, e.g. the owner's and the contributor's address |
| `TELEGRAM_BOT_TOKEN` | Bot token from @BotFather. Secret. |
| `TELEGRAM_CHAT_IDS` | Comma-separated chat ids: people or a group |
| `APP_URL` | Base URL for links (default `https://ledgerline-stellar.vercel.app`). People's wallets also show it when they sign in |
| `ALERT_WORKSPACES` | Optional comma-separated workspace ids that alert; empty means all |
| `ALERTS_DISABLED` | Optional kill switch (`true`) |

Email is on when `RESEND_API_KEY`, `ALERT_EMAIL_FROM` and `ALERT_EMAILS` are
all set. Telegram is on when `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_IDS` are
both set.

**Public demo:** the hosted demo lets anyone create a workspace. Without
`ALERT_WORKSPACES`, every visitor's workspace would alert your recipients. Set
it to your own workspace id, which is the `ws_...` id in the API calls the
app makes.

### Set them in Vercel

```sh
vercel env add RESEND_API_KEY production      # mark sensitive
vercel env add ALERT_EMAIL_FROM production
vercel env add ALERT_EMAILS production
vercel env add TELEGRAM_BOT_TOKEN production  # mark sensitive
vercel env add TELEGRAM_CHAT_IDS production
vercel env add ALERT_WORKSPACES production
```

Redeploy afterwards with `pnpm deploy:vercel`, because environment changes only
reach new deployments. Locally, put the same variables in `.env.local`, which
is gitignored. See `.env.example`.

## Set up Resend (email)

1. Create an account at resend.com, then **API Keys -> Create API key** with
   "Sending access". Copy it into `RESEND_API_KEY`.
2. **Verify a sender domain** under **Domains -> Add domain**. Add the DNS
   records Resend shows (SPF/MX and the DKIM TXT record) at your DNS provider
   and wait for "Verified". This step is required: without a verified domain,
   Resend only sends from its test address `onboarding@resend.dev`, and only to
   the email on your Resend account. The second recipient (the contributor)
   would get nothing.
3. Set `ALERT_EMAIL_FROM` to an address on that domain and `ALERT_EMAILS` to
   the recipients.

## Set up Telegram (instant pings)

1. In Telegram, open **@BotFather**, send `/newbot` and pick a name and a
   username. BotFather replies with the token: that is `TELEGRAM_BOT_TOKEN`.
   Treat it like a password.
2. A bot cannot message someone first, so each person sends the bot any
   message. For a team group, add the bot to the group and post a message
   there.
3. Find the chat id. Open
   `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser and read
   `result[].message.chat.id`: a positive number for a person, or a negative
   number starting with `-100` for a group. Put one or more, comma-separated,
   in `TELEGRAM_CHAT_IDS`.

Messages are sent as plain text, so display names cannot break formatting.

## Recommended setup: both

- **Telegram for the team's instant pings.** Use one group with the owner and
  the contributor in it. It shows up on phones within seconds and suits
  "payroll paid", "claim needs review" and "payout address changed".
- **Email for the record.** Send to both addresses. It gives a searchable,
  timestamped trail, and the audit log and on-chain anchors stay the source of
  truth.

## Checking it works

`GET /api/workspaces/:ws/alerts/status` (owner only) returns:

- which channels are configured, as booleans;
- the recipients, masked (`m***@gmail.com`, `-100***890`), and only when the
  workspace is in scope;
- the last 10 outbox rows for the workspace, each with its kind, channel,
  subject and status (`queued`, `retrying`, `sent`, `gave_up`), attempts and
  last error.

It never returns keys or full addresses.
