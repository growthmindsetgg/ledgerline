# Security and privacy notes

Ledgerline is a hackathon build on **Stellar testnet**. Nothing here is audited. The confidential token contracts (OpenZeppelin `stellar-contracts` v0.8.0) and the client SDK (`brozorec/stellar-confidential-token-sdk` at `aad1706`) are developer previews.

## What is private, and from whom

| Data | On chain | In the Ledgerline database |
| --- | --- | --- |
| Confidential balances | Encrypted (commitments). Readable by the holder, the workspace auditor and the company's owner, who makes and keeps the auditor key. | Not stored |
| Payroll and reimbursement amounts | Encrypted. Readable by the person paid, the owner and managers, the auditor and the Ledgerline server. | Encrypted at rest (AES-256-GCM, server key), and so are the texts that quote them: what was read on a receipt, and a claim's checks, description and decision reason. Payment errors, notifications and the audit log are kept without these amounts. |
| Who paid whom, and when | **Public** | Stored |
| Wrap (deposit) and unwrap (withdraw) amounts | **Public** | Stored, as a copy of the public events |
| Salaries, policy limits | Not on chain | Encrypted at rest (server key). Salaries: readable by the person paid, the owner and managers, the auditor and the server. Limits: every member and the server. A changed limit is also kept unencrypted in the audit log, on purpose: the auditor has to see which rules applied when. |

An employee who unwraps a whole salary in one go reveals it. The wallet page says that unwrapped amounts are public.

## Keys

- **Demo accounts** keep their Stellar key in the browser's `localStorage`. This is acceptable for a testnet demo where several people share one browser.
- **Wallet accounts** keep no key in the browser: only the address and wallet id are stored. The confidential keys are derived from a SEP-53 signature over a fixed message, never sent, and kept for the open tab only: in memory, and encrypted in `sessionStorage` so a page refresh does not ask the wallet to sign again. The AES-GCM key that encrypts them is non-extractable and lives in IndexedDB; entries expire after 12 hours and are dropped on sign-out (`apps/web/src/lib/key-vault.ts`). These keys read amounts and build proofs; every transaction still needs the wallet's own signature. Script running in the page could use them while the tab is unlocked. Before registration the wallet must give the same signature twice (a wallet that signs non-deterministically would bind keys it can never rebuild); after it, the derived key must equal the one registered on chain.
- **Confidential keys** are derived in the browser from the Stellar key through a SEP-53 signature. They are never sent anywhere.
- **The auditor key** is generated in the owner's browser. It is delivered only in the invite link's fragment (`#k=…`), which browsers do not send to servers. The join page removes it from the address bar after saving it.
- **Server keys:** the agent and two operators per workspace, encrypted at rest with `LEDGERLINE_DATA_KEY` (or a generated `.secrets/data-key`).
  - The agent can add and remove allowlist members and write audit anchors. It cannot move funds.
  - The operators can spend only what the owner grants with `set_spender`, until expiry. Revoking ends that at once. The contract refuses replays (3506), revoked allowances (3504) and expired ones (3505); `pnpm judge` shows the first two on chain.
  - The fee account pays network fees for managers and employees. It holds only XLM, has no role on any contract, and is separate from the agent, so emptying it can't stop approvals or the audit log.
- **SIP keys:** the keeper (holds only XLM; can call `execute`, which does nothing unless a plan is due and every check passes) and two feed updaters with separate keys, so one stolen key cannot move both feeds. They come from `LEDGERLINE_SIP_*` environment variables on Vercel, or `.local/sip-<name>-secrets.json` locally (gitignored). The test-asset issuer is kept in the same file and is not used by the server. The pool funder's key (`LEDGERLINE_SIP_LIQUIDITY_SECRET`) is used by the server: it trades the test pools back to the simulated prices and closes unsafe loans. Stolen, it could spend that account's test money and assets, nobody else's.
- **No secret is committed.** Shared-contract admin keys, the data key and the local database live in `.secrets/`, `.local/` and `data/`, all gitignored.
- **The live site** keeps its admin keys, data key and cron secret as sensitive Vercel environment variables (not readable back from the dashboard), with a local copy in `.hosted/` (gitignored). Its database is Turso; amounts and server keys in it are encrypted with that data key, as locally.

## Enforced limits

- **Covered network fees** (`packages/core/src/sponsor.ts`, checked on the signed transaction, not on what the caller says). It must come from the caller's own approved account, be signed by it alone, expire within 10 minutes and hold one action: a call to the company's token, its sealed claims contract, tUSDC or the app's investing contracts, or sending or accepting one of their assets. Everything else is refused, XLM included. At most 2 XLM a transaction, 20 a day per person and 500 a day per company, counted on what each transaction offers, which is more than it costs. `pnpm judge:sponsor` shows the refusals on testnet.
- **Expense policy** is deterministic code (`packages/core/src/policy.ts`). Claude's output fills form fields and can turn a claim down; it can't approve one. Receipt text is treated as untrusted data, and the system prompt tells the model to ignore instructions written on receipts. Even a manipulated extraction cannot approve anything: a claim over a limit needs a human, a required receipt whose amount couldn't be read needs a human, and auto-approval needs every hard and soft check to pass.
- **Separation of duties:** nobody can approve their own claim. Managers can invite employees only. A pay change by a manager is a request: nothing is paid by it until the owner sets it. The owner is told when a manager asks for a pay change, starts a pay run or closes one. Only the owner changes policy, pays from the treasury, grants allowances or offboards.
- **The owner's wallet confirms what could redirect money or show pay.** A sign-in alone isn't enough to invite a manager or auditor, approve a wallet, set or change pay, start a bonus run, pay one person extra, take something off one person's pay or undo that, turn on automatic payday, change spending limits, weekly and monthly caps or the expense policy, or offboard, close or reopen someone. Approving a claim that goes over a limit, a cap or the owner's amount takes the approver's wallet in the same way, a manager's too; so does one in a category without limits. The server answers with a text naming the company and the action, and does it only once the wallet has signed that text (`apps/api/src/confirm.ts`). A signature works once, for 5 minutes, for one person and for exactly that request. The app signs only texts that start as Ledgerline's own do, so a hacked server can't ask for the signature that opens a private balance.
- **New managers and auditors wait.** An invite link can be forwarded or leaked, so whoever opens one has no powers and sees no pay until the owner confirms that wallet.
- **A lost or copied session:** "Sign out on all devices" in the account menu ends every session of that person.
- **Who controls the company on Stellar** is checked every hour: the owner of its token and member list, any offer to hand them over, and extra keys on the owner's wallet. If something changed, the owner is told and sees a warning on every page. This reports a change; it can't undo one.
- **Expense policy in the company's own words.** The owner writes it or uploads a text file. Claude checks that each claim is for work and compares it with the policy. It must quote the rule that allows or forbids a claim, and the server checks that the quote is really there. Personal and forbidden spending is rejected; everything it isn't sure of goes to a manager, as do a claim that names a work reason for leisure, one it couldn't check, one that gives the reviewer orders, and one like a claim it rejected before. It can only make a decision stricter, never lift a limit. Claude judges what the claim and receipt say, so a false description of a real receipt can still pass.
- **Limits send a claim to a person, they don't stop one.** A manager can approve a claim over a category limit or a cap, with a wallet signature. The audit log keeps which ones. A copied session alone can approve only claims within every limit. Above the amount the owner sets, only the owner can. A manager and an employee working together are held by that amount for each claim, and in total by the money set aside on chain, which the owner controls. With sealed claims on, the contract knows approvers, not amounts: the server, not the contract, holds back a large claim that only a manager has signed for.
- **Asking and withdrawing can't get a claim paid.** A claim its sender asks a manager about needs that person's approval; one taken back and sent again for the same day does too. A receipt claimed again in the meantime can't be asked about.
- **One receipt, one payment:** a claim is compared with earlier ones by the file, by what was typed and by what the server read on the receipt, so another vendor or amount typed over the same receipt sends it to a person. So does a receipt a reviewer already turned down. A "Bill to" name is compared with the name the person had when they joined, not one they changed later.
- **Receipt files** are kept encrypted (AES-256-GCM, server key), so the server can read them. When AI reading is on, as on the live site, the photo, PDF or pasted text is also sent to Anthropic to be read. Only the person who claimed, the company's owner and managers, and its auditor can open one. A file that is never claimed is deleted the next time someone uploads a receipt after it is a day old; what was read from it stays in the database, encrypted. Its type is decided from its bytes, and it is served so that it can't run as a page of this site.
- **Sign-in message.** It names the website people should be on, and the wallet shows it before they sign. The name comes from `APP_URL`, never from the request, so a fake site that passes our message on shows our name, not its own.
- **Names and addresses.** Employees see their teammates' names, not their wallets. To send someone money, the app asks for that one person's address (20 an hour). When a new person's name looks like someone else's on Team, lookalike letters included, the owner is told on joining and again before approving the wallet.
- **Company contracts.** When a company is created, the server reads its two contracts on chain. It refuses them unless they run exactly the code Ledgerline published, belong to that owner, and use our verifier, auditor registry and dollar. So nobody can set up a company on a look-alike token and invite people to it. The app also reads every prepared call on the company's token and sealed-pay contract before it is signed. If signing would approve anything besides the call itself (for a deposit, the amount that was typed in), nothing is signed.
- **Automatic approval** covers every claim within budget that passes the checks. A convincing fake receipt within budget is therefore paid without a person looking, up to the amount for a new shop (100 to begin with, for each person and shop, until somebody approves a claim from it), the category's monthly limit and the money set aside for expenses. An owner who wants less can set a lower amount per category, and a monthly total for each person across every category.
- **Payroll limits:** at most 10,000,000 a person a month, and one regular payslip per person per month (a bonus run is separate). A manager can prepare only this month's regular pay, because their own is in it; extra runs, one person's extra pay or deduction, and other months are the owner's. A payslip's amount can change only while nobody is paying it, signing for it or has approved it on chain, and the owner's browser is refused if it is about to pay an older amount. When someone pays from the treasury, the server checks on chain that the payment went to that person.
- **Browser headers:** a content security policy limits which scripts the site can run, and other sites can't frame it. It doesn't limit which hosts the page connects to.
- **One payday, one run:** each payday is claimed by one scheduler round, must lie in the future when it is saved, and skips anyone no longer on payroll. A payment whose answer was lost is looked up on Stellar before anything is sent again. A run that was cut off is carried on with by one round only, and a job that was given up on can't send any more.
- **Invites** work once, for 14 days, and can be cancelled. Someone who was offboarded can return only on an invite made after that, and the owner approves their wallet again. Offboarding cancels the unused invites that person made, and for a manager every unused employee invite. The audit log records a fingerprint of the code, never the code. It names people as the owner approved them when they joined, not by a name they chose at a later sign-in. Managers see only invites for employees.
- **A leaked or edited database.** Sign-in tokens are kept only as keyed hashes, so reading them signs nobody in. Each encrypted amount opens only for its own row, person and payee: a salary copied to someone else, or a payslip pointed at another wallet, is refused instead of paid, and payslips are checked against the wallet the owner approved. The texts of a claim are sealed to that claim in the same way. Audit log entries from before this was added can't be changed: an amount someone typed into a note or reason then, or a payment error that quoted the remaining allowance, is still readable there. Someone who can write to the database can still change roles and statuses; what they could move is bounded by the allowances on chain, and it can only go to accounts on the company allowlist.
- **On-chain caps:** operator payments cannot exceed the allowance. A compromised API can at most spend the remaining allowances. The company allowlist is no second limit there: the server's own key manages the list, so a hacked server could add an account to it first.
- **Sealed claims (optional).** When the owner turns them on, a claim that needs a person's approval is paid by the SealedPay contract, from its own allowance. The contract pays a claim only after an approver's own signature on chain; once a claim is filed and signed, the server cannot change its amount or payee. The SealedPay contract is ours and is **not audited**; see below.

## What these checks don't cover

- **The owner's own key.** Whoever has it is the owner. Nobody can take it back for them.
- **Someone who can edit the database.** Amounts and pay are sealed to their person and wallet, so they can't be swapped, but roles and limits are ordinary rows. What such a person could spend is still capped by the allowances on chain.
- **A leaked auditor key.** It reads every amount on that company's token and can't be changed afterwards.

## Sealed claims: what a hacked server can and cannot do

The employee signs a claim holding a sealed amount (`amount*G + blinding*H`) and their own address. The approver's browser reads that claim from the chain, checks that it opens to the amount on screen and pays the claimant's owner-approved wallet, shows the approver that full address, and only then signs. The contract then releases only a transfer of that amount to that address, once.

Once a claim is filed and signed, the server cannot change its amount or payee. A hacked server could still try to substitute a different claim, or a different approver address, before anyone signs. The full-address checks are there to catch that: the approver sees the full payee address and their browser refuses a payee that is not the claimant's owner-approved wallet, and the owner sees every approver's full address before signing an approver change. Those checks compare against the team list the same server sends, so they are only as good as the owner's own check of each address when approving a wallet. Before every SealedPay signature the browser also checks on chain that the contract runs the published code (`SEALED_PAY_WASM_SHA256`) for this company's owner and token.

The SealedPay contract is ours and has **not been audited**. It has Rust tests, some of them random attacks (thousands of right and wrong calls checked against a separate record of what must be allowed), and a testnet run of attacks it must refuse (`pnpm judge:sealed`).

| A hacked API, holding all its keys, tries to | Result |
| --- | --- |
| Pay a claim nobody approved, or pay one twice | Refused by the contract (4006) |
| Pay on the approval of someone the owner has removed since | Refused by the contract (4006), also if that person is made an approver again: another approval is needed |
| File under an employee's claim id first, so the real claim is blocked | Refused by the contract (4010): the id starts with a hash of the payee's address, and only that payee can sign for it |
| Change the amount of a filed, approved claim | Refused by the contract (4007) |
| Send the approved amount to someone else | Refused by the token: the proof is bound to the payee (3506) |
| Use the contract's allowance without the contract | Refused: the token asks the contract, which never agreed |
| Show an approver a false amount, or a claim that pays someone else | Their browser refuses to sign: the claim on chain must hold the amount shown and pay the claimant's owner-approved wallet, and the full address is shown before signing |
| Substitute a different claim, or put its own address on the approver list | Not stopped by the contract. Caught only by the browser checks above and by the owner reading each full address before signing approver changes |
| Point the app at a look-alike contract | The browser checks the contract's code hash, owner and token on chain before every signature |

What it does **not** cover:

- Companies whose SealedPay contract runs an earlier build (`SEALED_PAY_EARLIER_SHA256`). It cannot be upgraded, so the rows on removed approvers and claim ids do not hold for them. After removing an approver there, reject the claims that person approved and that are not paid yet. New companies get the current contract.
- Claims the policy auto-approves still use the expense operator. A hacked server can spend what is left of that allowance, so keep it small and give SealedPay the larger one.
- Payroll, unless the owner approves each run on chain (below). Money set aside for the payroll operator can be spent by a hacked server on any allowlisted account, whether or not sealed pay is on, so a company that approves its runs should set none aside there.
- The checks run in the web app. Someone who can replace the web app's own code can change what it checks; a separate wallet still shows each transaction before it is signed.
- A fake receipt, or an approver who agrees to one.
- The server knows claim amounts and blinding factors (encrypted at rest).
- Approver rights live on chain. After a manager leaves or changes role, the owner must choose **Update approvers** on Treasury; offboarding someone who is an approver shows a reminder but signs nothing.

Known limit of the contract (it cannot be upgraded, so this stays until a new version):

- Approver entries expire after about 30 days without a `set_approver` call for them: the entry's storage rent is extended to ~30 days only when it is written. After that the approver cannot approve until the entry is restored or set again. The app does not renew approvers automatically yet.

### Pay runs

With sealed claims and pay on, the owner approves a pay run with one signature over every payee and hidden amount (runs above 50 people take one per 50). The contract then pays each payslip once, to that person, for that amount.

| A hacked server tries to | What stops it |
|---|---|
| Pay someone else, another amount, or a payslip twice | The contract refuses |
| Approve a run itself, or have a manager do it | Only the owner's signature counts |
| Show the owner one amount and have them sign another | The owner's browser opens every hidden amount |
| Swap someone's wallet | The owner's browser compares it with the wallet the owner approved. If the server lies about that too, **only the full address on the owner's screen** gives it away |
| Have the owner approve a month again | The browser works out each payslip's id from the person and the month, and the contract takes an id once |
| Add someone, change a salary, or call a run extra pay before the owner signs | **Only the owner's own look at the list**: names, full addresses, amounts and total are shown, and extra pay is marked |

An approved payslip stays payable until it is paid or the owner cancels it, which takes their signature. For someone who has left since, the server pays it only when a person presses Pay, and never once their account is closed; a hacked server could, so cancel first.

## Privileged roles in the shared contracts

| Contract | Role | Holder |
| --- | --- | --- |
| Verifier | manager (can change verification keys; a wrong key would accept forged proofs) | Deployer key |
| Auditor registry | manager (registers auditor public keys) | Deployer key; the API registers keys on request |
| Factory | deploys company tokens | Anyone |
| Company token | admin, config, freeze, clawback | The company owner |
| Company allowlist | admin: owner; manager: workspace agent | |
| SealedPay (one per company) | owner: chooses approvers and grants the allowance. No upgrade function | The company owner |
| AuditAnchor | writer per stream, set once at registration by whoever registers it first. Anybody who knows a workspace's id can; the app notices, stops stamping that log and says so on Testing tools | The workspace agent |
| SIP | none: no admin, no upgrade; venue, feeds, tUSDC and assets fixed at deploy | Each plan's terms: only its owner, by signature |
| SIP mock feeds | updater (sets the simulated prices) | Feed keys A and B, held by the API |
| Test assets (`tGOLDTEST`, `tSILVERTEST`, `tSTOCKTEST`) | classic issuer | SIP setup key in `.local/` |

The company owner is one key unless they turn on two-person signing. Then Stellar itself refuses every transaction of theirs without a second person's signature, and the server refuses settings changes without it: [two-person-signing.md](two-person-signing.md). It is off by default, and a stolen owner key can still sign in and read.

On the canonical testnet deployment the deployer key has not been burned, because this is testnet. Production would move the verifier manager to a multisig or burn it.

## Recurring buys (SIP)

The SIP contract pulls an employee's public tUSDC under a standing allowance they sign (capped, at most about 180 days). It can only buy the asset named in the employee's signed terms, through the router fixed at deploy, and only send it to the same employee; it fails unless the employee received at least `min_out`, worked out from two feeds that must be fresh (10 minutes) and agree within 1%. Nothing may stay in the contract after a run. The employer has no function in it. `pnpm judge:sip` shows each refusal on chain. Remaining risks: if both feed keys are stolen, a buy can happen at whatever price the two feeds agree on (still capped by the plan's maximum price, if the employee set one), losing at most one period's amount per plan each period until the feeds are fixed or the employee pauses; the buys and their amounts are public on Stellar.

## Buying, selling, lending and borrowing

Each action is one transaction signed by the person's own wallet, with no standing approval. The server has no part in it beyond saying which contracts to use, and neither does the employer. A trade's minimum is worked out in the browser from the pool and two feeds; the 3% ceiling on the accepted price change is in our client, not in a contract.

The lending pool (`contracts/lend`) has no admin and cannot be upgraded. It lends against the lower of two feeds, which must be at most 10 minutes old and agree within 1%, and never against a price above five times the asset's starting price. Lending, repaying in full and leaving never need a price. Remaining risks: it is ours and **not audited**; someone holding both feed keys can set prices inside those bounds; if a loan can't be covered, everyone lending shares the loss; and one job of ours closes unhealthy loans, so if it stops they wait for someone else to act. That job pays from the test liquidity account, whose key is on the server: stolen, it could spend that account's test money and assets, but touch nobody else's. Limits and reasoning: [LEND-SPEC.md](LEND-SPEC.md).

## Known gaps

- **Proofs are not yet zero-knowledge.** OpenZeppelin's confidential token v0.8.0 verifier accepts only the non-zk UltraHonk flavour, so OpenZeppelin does not guarantee that proofs keep balances and amounts private ([package README, "Zero-knowledge setting"](https://github.com/OpenZeppelin/stellar-contracts/blob/v0.8.0/packages/confidential/README.md)). The v0.8.0 audit (finding CR-03) showed how much this can matter: before a fix, public proofs alone could reveal balances and, after about 700 proofs, an account's viewing secret. We use the fixed circuits, but the fix closes that one leak and does not make proofs zero-knowledge. Nethermind's verifier now supports zero-knowledge proofs; OpenZeppelin's token does not use it yet. Details and sources: [FINDINGS.md](FINDINGS.md#2-the-privacy-gap-to-know-about). Treat amount privacy as unproven and use test assets only.

- The SDK does not check on chain that a registered public key matches the derived keys. This is the SDK's documented gap.
- The public RPC keeps events for about 7 days, so the server copies each company's events to its own database about every half hour. They hold what is already public on chain, and each browser still checks the balance it rebuilds against the chain. Events the network had already dropped before a company's copy began can't be recovered. A server that withheld events could make a balance or the auditor view incomplete, never wrong without the check failing.
- The server can read salaries and claim amounts (D5 in ARCHITECTURE.md). Client-side encryption with a workspace key would remove that.
- Owner-signed payments are checked on chain for success, sender, contract and recipient. The amount is encrypted, so it is verified through the auditor view, not by the server.
- The company's fee account is visible as the payer of its people's transactions, investments included. Their addresses are already public on the company's token, so this links nothing new, but it makes the link easier to see.
- When the owner closes someone's account, the company stops paying their fees. Public tUSDC still in that wallet then needs a little XLM to move, so they should send it on first. The reserves locked for them (1.5 XLM, plus 0.5 for each investment asset) are not reclaimed.
- What the audit stamp shows: the log up to that entry hasn't changed since it was stamped. It does not show that an entry was true when it was written, or who wrote it. The contract keeps only the newest stamp, the page gets the contract's address from the server, and whoever registers a stream name first holds it.
- Sessions are bearer tokens valid for 7 days, stored in `localStorage`. Signing out ends the session on the server too. Sessions that have ended are deleted at the next sign-in. API answers carry `Cache-Control: no-store`, so no browser or proxy keeps a copy.
- The live site is an open testnet demo: anyone can create a company, and its faucet mints test dollars for anyone. Rate limits, counted in the database and keyed by a keyed hash of the IP (on the plain server the address of the connection, not a header the caller can write) or user id: the faucet allows 30 calls an hour per IP; sign-in 60 challenges and 60 verifications per 10 minutes per IP; reading receipts (the invoice check counts as one) and submitting claims 30 each per 10 minutes per user; workspace creation 10 an hour per user (drafts, which fund an account from Friendbot, also 30 an hour per IP). Covering a network fee is limited to 60 per 10 minutes and opening an account to 20 an hour, per user; looking up a teammate's address to 20 an hour per user; auditor keys to 30 an hour and saved chain events to 300 per 10 minutes, per IP. Most other routes have no limit of their own; production should add one at the edge too. Claude receipt reading has a per-company daily token budget (`AI_DAILY_TOKEN_CAP`, default 200,000). Details: [AI-AGENTS.md](AI-AGENTS.md).

## Reporting

This is a hackathon project. Open an issue on the repository.
