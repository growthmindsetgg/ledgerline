# Ledgerline

**Confidential payroll and expense reimbursements for companies that pay in stablecoins, on Stellar.**

Salaries and reimbursements move as confidential transfers on Stellar: the chain records who was paid and when, with the amount encrypted (see the proof caveat under [Privacy](#privacy-what-is-hidden-and-what-is-not)). An AI assistant reads receipts and checks claims against the company's policy; it can make a decision stricter but never approves or pays one. A deterministic policy engine decides, and automatic payments come from an on-chain allowance that the contract caps. The company's auditor can decrypt every amount and match it against the books, without trusting the server.

Runs on **Stellar testnet** with a test dollar, tUSDC.

[![CI](https://github.com/growthmindsetgg/ledgerline/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/growthmindsetgg/ledgerline/actions/workflows/ci.yml)

## Check it in five minutes

| To see | Do this |
| --- | --- |
| The product, without a wallet | Open [the demo](https://ledgerline-stellar.vercel.app/demo) and press **Set up a test company for me** (about 100 seconds) |
| A salary with its amount hidden | [Payment from the owner to Ana](https://stellar.expert/explorer/testnet/tx/d9259e2ea084c442c20f292615cc788cf63e6bfc96398d5c24e219eac12685cf) on a public explorer: sender and receiver show, the amount doesn't |
| A payment the owner didn't have to sign | [The operator pays Ana](https://stellar.expert/explorer/testnet/tx/8ccfea69c415cd92718048833bfb39924c711bcbec9dfd17f2a104bec15c784a) from a capped allowance |
| One payment proved to an outsider | As Ana, **My wallet**, then **Prove a payment**. Check the saved file at [/verify-payment](https://ledgerline-stellar.vercel.app/verify-payment), signed out |
| Every step, run by yourself | `pnpm install && pnpm judge` (4 to 6 minutes, new transactions each time) |

What is ours, what is a library and what is simulated: [Integrated vs stubbed](#integrated-vs-stubbed). What isn't done or audited: [Known limitations](#known-limitations).

## Try it live

**https://ledgerline-stellar.vercel.app**: the landing page explains the product. **Try the demo** ([ledgerline-stellar.vercel.app/demo](https://ledgerline-stellar.vercel.app/demo)): create a demo account (a fresh testnet key kept in your browser, no install), keep "Show the guided demo" ticked to have the steps beside you, and see [docs/DEMO.md](docs/DEMO.md). In a hurry, **Set up a test company for me** on the same page builds a funded test company with a demo owner, employee and auditor, pays the employee once privately and sets a 100 tUSDC expense allowance, in about two minutes of real testnet transactions. **Sign in with a wallet** (header: **Sign in**) opens wallet sign-in (`/start`) for a Stellar wallet set to Testnet; creating a company that way takes up to six wallet approvals. Proofs are made in your tab; a registration proof takes about 10 seconds and a payment about 15. Anyone can run the live test at `/proof` without signing in: it runs the whole money flow on testnet in about two minutes, with a link to each transaction. Company owners also get a **Testing tools** page (`/admin`) with the 28 specimen invoice checks (a dry run) and the same live test. **How it works** (`/docs`) explains every part of the app with diagrams, in plain words or technically.

The live site is the same code as this repository (branch `overnight`), deployed on Vercel (web app plus one Node function, with Turso as its database and Vercel crons for scheduled payroll, audit anchoring, recurring buys, closing unsafe loans and keeping the contracts alive). It runs its **own copy** of the shared contracts, listed under [Deployed contracts](#deployed-contracts-stellar-testnet); the evidence run below used the canonical copy. Claude reads receipts there, photos and text, so they are sent to Anthropic; without a key, the rule-based parser is used. Anyone with the link can create companies on it; treat everything on it as public test data.

## How to run

Requirements: Node 24 (tested; 22.13 is the minimum, for built-in `node:sqlite`), pnpm 10, internet. No Rust and no API keys needed. Developed and tested on Windows 11; the code uses no platform-specific paths, but macOS and Linux were not tried.

```sh
pnpm install
pnpm judge
```

`pnpm judge` runs the whole money flow headlessly on testnet, with real proofs made by bb.js, and prints every transaction. It takes 4 to 6 minutes and exits non-zero if any step fails or any expected refusal gets through.

Then open the app:

```sh
pnpm dev:api     # terminal 1, API on :8787
pnpm dev:web     # terminal 2, open http://localhost:5173
```

**On a fresh clone**, the first `pnpm judge` or `pnpm dev:api` deploys your own copy of the shared contracts to testnet. No admin keys are committed, and your copy funds the tUSDC faucet. This takes one to two minutes, once; later runs reuse it. In our clean-copy rehearsals, `pnpm judge` took 5 min 47 s including that deploy, and `pnpm dev:api` was listening after about 90 s. Until the API prints `listening`, the web app shows "Can't reach the Ledgerline server".

[docs/DEMO.md](docs/DEMO.md) is a 10-minute click-through playing owner, employee and auditor in one browser. More commands (tests, typecheck, environment variables) are in [AGENTS.md](AGENTS.md).

## What it does

| Area | What you can do | On chain? |
| --- | --- | --- |
| Company workspace | The owner deploys the company's own confidential tUSDC token and allowlist from the browser, and creates an auditor key. Roles: owner, manager, employee, auditor. Invite links. Two-step offboarding. | Yes |
| Treasury | Get test dollars, wrap them into the confidential balance, unwrap. Turn on **Automatic payments** for pay and claims: money set aside up to a cap and an end date, held on chain as an allowance the owner can change or take back. | Yes |
| Payroll | Salaries (encrypted at rest), pay runs, extra pay or a one-time deduction for one person with a reason, monthly schedule (on the day and hour where the owner lives). Pay from the treasury (one proof per payslip in the owner's browser), from the money set aside for automatic payments (the payroll operator's allowance), or, with sealed claims and pay on, approve the whole run with one signature and the SealedPay contract pays exactly those people those amounts. | Yes |
| Expenses | Upload a receipt. Claude (or the built-in parser) proposes the fields. The policy engine rejects, sends to review, or auto-approves, and approved claims are paid from the money set aside for them (the expense operator's allowance). Reviewers approve or reject with a reason. | Yes |
| Audit | Hash-chained activity log anchored on chain. The auditor decrypts every amount on the company token in their browser, sees each matched to a payroll or expense record, and can save that check as a CSV. | Yes |
| Prove a payment | Whoever was paid saves a file that proves the amount of one payment, for a landlord or a bank. Anyone can check it on a public page, in their own browser. The other payments stay private. | Checked against the chain |
| Reports | Monthly spend, six-month trend, CSV export of a month (with each claim's shop, receipt date, invoice number, purpose and approver, and the reasons for extra pay and deductions), software subscriptions tracker. Payments count on the day they were paid, in the reader's time zone. | Off chain |
| Invest: buy, sell, lend, borrow | Buy or sell a test asset now, lend tUSDC for interest, or borrow tUSDC against a test asset, with everything added up on one screen. Signed only by the person; the employer sees nothing. All of it is public on Stellar. Lend and Borrow show only where the lending pool is set up, as it is on the live site. | Yes (testnet, test assets) |
| Invest: recurring buys (adjustable SIP) | An employee's recurring buy of a test asset from their own public tUSDC: pick an amount and every 1, 2 or 4 weeks; edit, skip, pause, resume or stop at any time. Only the employee can change it; the employer sees nothing. The buy itself is public on Stellar. Test assets with simulated prices. | Yes (testnet, test assets) |

### How the AI is kept inside the limits

1. Claude (`claude-opus-5-5`, structured outputs) reads the form fields, flags anything on a receipt that can't be real, and compares the claim with the company's policy. Its answer can only make a decision stricter. Receipt text is treated as untrusted data.
2. The policy engine in `packages/core/src/policy.ts` decides:
   - **Rejects:** personal spending, what the company's policy forbids, duplicate receipt.
   - **Approves claims within budget:** nobody has to look, unless something looks wrong. The owner can set a lower amount per category, a monthly total per person, or review everything.
   - **Weekly and monthly caps:** every employee and manager has both, from their spending role or set for them alone. A claim that goes over either one always needs a manager's approval.
   - **Sends to a human:** over a category limit or a weekly or monthly cap, however small the claim, no receipt file where one is required, a required receipt whose amount couldn't be read, a likely duplicate, an invoice number already claimed, one bill or order claimed in parts to stay under a limit, something on it that can't be real, a large first claim from a shop nobody has approved before, a third warning for one person in a month, a shop name that looks made up, an amount above the receipt's total, totals that don't add up, a vendor that isn't the one on the receipt, small claims without a receipt that add up over the month (ones a person approved no longer count), an owner's own claim, another currency (the approver enters the amount in USD), someone else's bill, text aimed at the reviewer, a date out of range.
   - **Checks that it's for work:** the claim says what it was for, and Claude compares it with the company's policy, which the owner writes or uploads as a text file. A night at a pub is rejected; one that names a client or a team event goes to a manager, and so does a claim no rule clearly allows, every miscellaneous one, and a rejected one whose sender chooses **Ask a manager** or sends it again. Claude can only make a decision stricter.
   - **Notes on the record:** details the employee typed or corrected.
   - **Large claims go to the owner:** above an amount the owner sets (2,000 in a new company), a manager can't approve, and the owner's wallet signs for it. Bills from one shop for one day count together. A manager signs with their wallet to let a claim over any other limit.
   - Whoever sent a claim can withdraw it until somebody decides. Sent again, it waits for a person.
   - Nobody can approve their own claim.
3. Automatically approved claims are paid by the expense operator, which can only spend the confidential allowance the owner granted, until it expires. When the allowance is short, the payment is refused before anything is sent (the contract would refuse it too), and the claim waits with the reason shown. It is paid by itself once enough money is set aside. A payment that fails, usually because the network didn't answer, is tried again by itself up to five times, but never while an earlier attempt could still go through.

## Privacy: what is hidden and what is not

- **Hidden on chain:** confidential balances and every payroll, reimbursement and operator payment amount.
- **Public on chain:** who paid whom, when, and the amounts of wraps and unwraps. Unwrapping a whole salary at once reveals it.
- **The auditor** of a workspace can read every amount on that company's token.
- **A payment proof** shows its one amount to anyone who has the file, and can be passed on. It proves which wallet was paid, not who is showing it. The circuit is the SDK's `disclose_recipient`, which hasn't been audited.
- **The Ledgerline server** stores salaries, claim amounts (with each claim's checks, description and decision reason), receipts and what was read on them, and policy limits encrypted with a server key. One exception, on purpose: when a policy limit is changed, the new limit also stays readable in the audit log. The server can read them; it cannot move treasury funds. When AI reading is on, as on the live site, it sends receipts to Anthropic to be read.
- **Proof caveat:** OpenZeppelin's confidential token v0.8.0 verifier accepts only the non-zero-knowledge UltraHonk flavour, so OpenZeppelin does not guarantee that proofs keep balances and amounts private ([package README](https://github.com/OpenZeppelin/stellar-contracts/blob/v0.8.0/packages/confidential/README.md)). The verifier now supports zero-knowledge proofs, but the token does not use them yet ([docs/FINDINGS.md](docs/FINDINGS.md)). Treat amount privacy as unproven; use test assets only.

Details, keys and trust assumptions: [docs/SECURITY.md](docs/SECURITY.md). What the AI and the automated operators can do, their limits, and how to run them: [docs/AI-AGENTS.md](docs/AI-AGENTS.md). Design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Measurements, open problems and the roadmap: [docs/FINDINGS.md](docs/FINDINGS.md).

## Integrated vs stubbed

| Piece | Status |
| --- | --- |
| OpenZeppelin confidential token suite v0.8.0 (verifier, auditor registry, factory, compliant token, allowlist) | **Integrated**, deployed by us from the pinned tag |
| `stellar-confidential-token-sdk` (MIT, commit `aad1706`), bb.js 0.87.0 | **Integrated**, proofs made in the browser and in Node |
| AuditAnchor contract | **Ours**, Rust |
| SealedPay contract ([`contracts/sealed-pay`](contracts/sealed-pay/src/lib.rs)) | **Ours**, Rust, with random attack tests. Optional per company (Treasury, **Sealed claims and pay**). Pays a payslip only if the owner approved that exact hidden amount and payee on chain, once per person and month. Pays a claim only if a person who is still an approver approved that exact hidden amount and payee on chain: once a claim is filed and signed, the server cannot change its amount or payee. A hacked server could still try to substitute a different claim or approver, which the approver's and owner's full-address checks are there to catch ([SECURITY.md](docs/SECURITY.md#sealed-claims-what-a-hacked-server-can-and-cannot-do)). **Not audited.** `pnpm judge:sealed` runs it on testnet with attacks that must all be refused, in 2 to 5 minutes. |
| Network fees paid by the company | **Ours, on testnet.** Employees and managers never need XLM: a fee account per company opens their account and pays every fee, with daily limits. On testnet Friendbot fills it; on a real network the company would. `pnpm judge:sponsor` shows it, and the refusals. |
| Claude receipt extraction | **Integrated, optional.** Used when `ANTHROPIC_API_KEY` is set; otherwise a rule-based parser reads text receipts and the text layer of digital PDFs (pdf.js). The deterministic receipt checks run on that text, or on the model's verbatim transcript for photos. See the note under Known limitations. |
| tUSDC | Classic Stellar asset plus its SAC, issued by our deployment so anyone can use the faucet. Circle's testnet USDC is not used. |
| Hosting | **Vercel** (static web app, one Node function, five crons) with **Turso** (libSQL) storage. Locally the same API runs as a Node server on `node:sqlite`. See [AGENTS.md](AGENTS.md#hosting-on-vercel). |
| Adjustable SIP (recurring buys) | **Ours, on testnet.** Rust contract `contracts/sip` (no admin, no upgrade) swapping on **Soroswap testnet**, with two mock SEP-40 price feeds. The assets (`tGOLDTEST`, `tSILVERTEST`, `tSTOCKTEST`) are test assets we issue; their prices are **simulated** by the keeper, not real market data. Spec: [docs/SIP-SPEC.md](docs/SIP-SPEC.md). |
| Lending pool ([`contracts/lend`](contracts/lend/src/lib.rs)) | **Ours, on testnet.** Rust, no admin, no upgrade. Loans against the same test assets and **simulated** prices. **Not audited.** Spec: [docs/LEND-SPEC.md](docs/LEND-SPEC.md). `pnpm judge:invest` runs every action and refusal on testnet. A job closes unsafe loans every two minutes. |
| Partner lending or yield, real tokenized stocks | **Not integrated.** `GET /api/modules` documents each interface. No partner protocol is called. Design: [docs/INVESTING-PLAN.md](docs/INVESTING-PLAN.md). |

## Deployed contracts (Stellar testnet)

Canonical deployment, from [`deployments/testnet.json`](deployments/testnet.json):

| Contract | ID |
| --- | --- |
| tUSDC (SAC) | [`CC62AOH5R2JHLSAI3D2KDZQMLPQIDAXATALWKTLSNR2DEDUDVAKQEI3C`](https://stellar.expert/explorer/testnet/contract/CC62AOH5R2JHLSAI3D2KDZQMLPQIDAXATALWKTLSNR2DEDUDVAKQEI3C) |
| Verifier | [`CB53IC7GYUU5FF6XKZS6XBMDQSFJW62EBOJBT3O2RFECNAPC7CWSXKIC`](https://stellar.expert/explorer/testnet/contract/CB53IC7GYUU5FF6XKZS6XBMDQSFJW62EBOJBT3O2RFECNAPC7CWSXKIC) |
| Auditor registry | [`CBPSOD5MQVR2NW77VYSVD5E2MQDZYUJCVYVCGSQJ6CF4MXMHQZYGCOHO`](https://stellar.expert/explorer/testnet/contract/CBPSOD5MQVR2NW77VYSVD5E2MQDZYUJCVYVCGSQJ6CF4MXMHQZYGCOHO) |
| Token factory | [`CB5HGXJBONALA2D4JWCQDXEU6IFAWTD72MBYAXWEMH62LCPK4ZVT4FW7`](https://stellar.expert/explorer/testnet/contract/CB5HGXJBONALA2D4JWCQDXEU6IFAWTD72MBYAXWEMH62LCPK4ZVT4FW7) |
| AuditAnchor | [`CCGFEDCZT2PXTXNG6CXV7KQOBAQ2DIFLNS5YVEIVW54NP4Z2TS3KHZYO`](https://stellar.expert/explorer/testnet/contract/CCGFEDCZT2PXTXNG6CXV7KQOBAQ2DIFLNS5YVEIVW54NP4Z2TS3KHZYO) |

Each company gets its own compliant token and allowlist from the factory. Wasm hashes are in `deployments/testnet.json` and `contracts/wasm/SHA256SUMS`.

The live site uses its own deployment of the same wasms, from [`deployments/hosted-testnet.json`](deployments/hosted-testnet.json) (deploy transactions included):

| Contract | ID |
| --- | --- |
| tUSDC (SAC) | [`CCCBTIU27BGCAB6YNNE6IQACVF2N6DCQDUXLAOMIZQTRZZSGTDNXYWKN`](https://stellar.expert/explorer/testnet/contract/CCCBTIU27BGCAB6YNNE6IQACVF2N6DCQDUXLAOMIZQTRZZSGTDNXYWKN) |
| Verifier | [`CCAE5EZ2CLTSZ37NMVMOHPTG6ZAVHXEMBNNK5XPZDVVK6YRBDBXN6CSX`](https://stellar.expert/explorer/testnet/contract/CCAE5EZ2CLTSZ37NMVMOHPTG6ZAVHXEMBNNK5XPZDVVK6YRBDBXN6CSX) |
| Auditor registry | [`CAGD6UM7U2JKMZMTKFQGV7LESPHHQJS7T5WLX46L57QSAQ7Y7FU4GM5H`](https://stellar.expert/explorer/testnet/contract/CAGD6UM7U2JKMZMTKFQGV7LESPHHQJS7T5WLX46L57QSAQ7Y7FU4GM5H) |
| Token factory | [`CDFWTFHGGHOZJ7MZCTAJSNPDDP6M5P7Z7MOPJSGSZCNJQUE65OPZEIIJ`](https://stellar.expert/explorer/testnet/contract/CDFWTFHGGHOZJ7MZCTAJSNPDDP6M5P7Z7MOPJSGSZCNJQUE65OPZEIIJ) |
| AuditAnchor | [`CBJCEY3NLKSUGOTB2HEQ2FJ4DEWT5MUHPGPSYRJ4PTMGWBGWMZJTEDND`](https://stellar.expert/explorer/testnet/contract/CBJCEY3NLKSUGOTB2HEQ2FJ4DEWT5MUHPGPSYRJ4PTMGWBGWMZJTEDND) |

### Adjustable SIP (testnet, the live site's tUSDC)

From [`deployments/sip-testnet.json`](deployments/sip-testnet.json), set up by `pnpm sip:setup` against the live site's tUSDC ([`CCCBTIU2…`](https://stellar.expert/explorer/testnet/contract/CCCBTIU27BGCAB6YNNE6IQACVF2N6DCQDUXLAOMIZQTRZZSGTDNXYWKN)):

| Contract | ID |
| --- | --- |
| SIP (venue: Soroswap router [`CCJUD55A…`](https://stellar.expert/explorer/testnet/contract/CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD)) | [`CB4CQPTH…`](https://stellar.expert/explorer/testnet/contract/CB4CQPTHWV5RWL2MVSXFFBLPUJ4PVLPQCUNBLJN2I5M3DHZQQFGIEKVZ) |
| Mock price feeds A and B (simulated prices, separate updater keys) | [`CABJSBWS…`](https://stellar.expert/explorer/testnet/contract/CABJSBWSIO5AGTW6YMALXYYNFVL4BPQQWNTAH6ZUMWWCF7OX3VBJV3C6), [`CBKTU3AO…`](https://stellar.expert/explorer/testnet/contract/CBKTU3AOMSABD2GRKGD63JKHR6HTMY44IR5ZY2J2QT4KENORUO6CWGYS) |
| Attack instance for `pnpm judge:sip` only (mock venue [`CDMODKEI…`](https://stellar.expert/explorer/testnet/contract/CDMODKEICI4JWVENRJAM4WYNLFC2NHNRJRAVHNK3V3RRPNOQNSJJT4WN)) | [`CAWA52W6…`](https://stellar.expert/explorer/testnet/contract/CAWA52W6IJKWPAZP75BJ5W47OWWT4AYWYOEOB32C25KKUTHTHO2I3TBA) |

[`deployments/sip-run.json`](deployments/sip-run.json) is a full `pnpm judge:sip` run (2026-12-24: 18/18 checks in 445 s). Each refusal was signed while the call would pass and submitted after the attack, so it failed on chain:

| Step | Result |
| --- | --- |
| Keeper buys 25 tUSDC of tGOLDTEST through Soroswap (keeper holds only XLM) | Ana received 0.3114 tGOLDTEST for 25 tUSDC, [`cd7b9808…`](https://stellar.expert/explorer/testnet/tx/cd7b98084eab7c2b61335234fb1a0c6ee3e988e0a2ab8a724abbdb7bf34c593e) |
| A second runner submits the same period's buy | refused on chain (error 6), [`80467430…`](https://stellar.expert/explorer/testnet/tx/80467430780db24efeafedd7c0ace342874390435f47e36eb2ba2dbcfe05a9b6) |
| Feed A moves 100 times up | refused on chain (error 10), [`890cfb38…`](https://stellar.expert/explorer/testnet/tx/890cfb386bc4cb478bdd7d53e4a7e1744de478d7e232727c2888e07115f65311) |
| Feed B moves 100 times down | refused on chain (error 10), [`bb86d685…`](https://stellar.expert/explorer/testnet/tx/bb86d6857f0a307ee5274e87fe4b79c1791ace5b3e7ded9f46418a65f476cacd) |
| Feed B stops updating (11 minutes old) | refused on chain (error 9), [`ecf0e022…`](https://stellar.expert/explorer/testnet/tx/ecf0e02271981bd69bcf2280a366f23841157bfd0258c4f1eca0dea2518b11c4) |
| Venue delivers half of what it reports | refused on chain (error 13), [`5fe0b470…`](https://stellar.expert/explorer/testnet/tx/5fe0b4705afbbd6b639cfcda568f210ca6e6c1f2f231e63fc4e70bc75824bfab) |
| Venue delivers nothing | refused on chain (error 13), [`6dafefd9…`](https://stellar.expert/explorer/testnet/tx/6dafefd9a58963ffbf84a60f12dde55c9e9f001f2eb414ea772988f0bb67ffac) |
| Keeper runs a paused plan | refused on chain (error 2), [`96c52a0f…`](https://stellar.expert/explorer/testnet/tx/96c52a0ff173efb399dd861c2ef48ade635ae1f466b804c5d0ed727e67e220bc) |
| Keeper runs a stopped plan | refused on chain (error 3), [`74ee40d3…`](https://stellar.expert/explorer/testnet/tx/74ee40d3ef771e3e4a216ee434743702698924ec864962d5ee778933a7ca192f) |
| Keeper runs after the plan's end date | refused on chain (error 5), [`dcc39e1b…`](https://stellar.expert/explorer/testnet/tx/dcc39e1bd0448ed88594cda14ab1a6596ed83c8d0086cbf3e10bfd56dee59dec) |
| The employer tries to raise the amount | refused on chain; amount unchanged, [`0e99d307…`](https://stellar.expert/explorer/testnet/tx/0e99d3079d29b8e063241d29c27ccf12d5ab7fad7877eb0e1ea8240b4e9b0173) |
| A stranger tries to raise the amount | refused on chain; amount unchanged, [`45e6dc86…`](https://stellar.expert/explorer/testnet/tx/45e6dc8698ac63e1c5231ddbae2d4e0e5a1f1fa3ec8459e1c76c80dbdf2c127c) |

### Evidence run

[`deployments/judge-run.json`](deployments/judge-run.json) is a full `pnpm judge` run against the canonical deployment. It lists every transaction hash. Highlights:

Run of 17 Dec 2026: 27 transactions in 234 s.

| Step | Result |
| --- | --- |
| Company token created through the factory | [`CB7TCRBT…`](https://stellar.expert/explorer/testnet/contract/CB7TCRBTTT4M3BFH4PQB6CEKB7SS6MU37UXCF2KQQLT3SFXIHJDEYKNP) |
| Owner wraps 2,000 tUSDC (public amount) | [`643173bb…`](https://stellar.expert/explorer/testnet/tx/643173bbab194984f2ba7f2a2f7572f829d5dc439d0fcb3b5f92ba5962e9630a) |
| Owner pays Ana (amount hidden) | [`d9259e2e…`](https://stellar.expert/explorer/testnet/tx/d9259e2ea084c442c20f292615cc788cf63e6bfc96398d5c24e219eac12685cf) |
| Owner grants the operator a 600 allowance | [`b9178be6…`](https://stellar.expert/explorer/testnet/tx/b9178be6697bf2ca4441e59b2c7aed555fa8cf6a137556f833936bfdcfc85cce) |
| Operator pays Ana from the allowance, without the owner | [`8ccfea69…`](https://stellar.expert/explorer/testnet/tx/8ccfea69c415cd92718048833bfb39924c711bcbec9dfd17f2a104bec15c784a) |
| Operator replays a payment against the same allowance | refused by the contract (3506) |
| Owner revokes the operator | [`6de16a17…`](https://stellar.expert/explorer/testnet/tx/6de16a175cc3238ca808973661b0e6bac5df1dc9f10a598a0c65f694bfc64724) |
| Operator submits a payment it proved before the revoke | refused (3504) |
| Ana unwraps 100 to public tUSDC | [`19a58281…`](https://stellar.expert/explorer/testnet/tx/19a582811bfc3390e027f1643b7d9ef977e8d8948687462cd9a742a8661d6a68) |
| Ravi removed from the allowlist | [`36eaaf85…`](https://stellar.expert/explorer/testnet/tx/36eaaf85b2951c42922dd14a763d090ec47b0d1d22210b9636a240583ef3e1c6) |
| Ravi tries to unwrap; owner tries to pay Ravi | both refused (3602) |
| Auditor decrypts all 5 confidential payments | totals match the payroll ledger |
| Audit-log head anchored on chain | [`24a71ec2…`](https://stellar.expert/explorer/testnet/tx/24a71ec265bb874cae58025c8b22fb53fad3f322102d672087ef64cdba343033) |

## Known limitations

- Testnet only; Ledgerline's own code is not audited, and the v0.8.0 proofs are not yet zero-knowledge (see Privacy above). Demo accounts keep their Stellar key in the browser's `localStorage` so one browser can play every role.
- **One owner key** controls a company unless the owner turns on two-person signing in Settings (off by default). See [docs/two-person-signing.md](docs/two-person-signing.md).
- **Wallets** connect through the Stellar Wallets Kit's modules (Freighter/Varial, Hana, Klever, OneKey, Bitget). Ledgerline needs a wallet that signs transactions and SEP-53 messages, because each person's confidential keys come from a message signature (the SDK's signer root). The code verifies every such signature, requires two identical signatures before the keys are registered, and afterwards requires the keys to match the ones registered on chain. The full flow (sign-in, company creation, registration, wrap) was tested with a development wallet that answers like a SEP-53 extension; Freighter has joined a company as an employee on the live site (sign-in, trustline and [private balance registration](https://stellar.expert/explorer/testnet/tx/cb3d5002bc14f41f59e59887b0bc66141a80765b3f9076346112af18c2bc4648), with the company paying both fees) and was then [paid a private salary](https://stellar.expert/explorer/testnet/tx/6f8ba30b2ce4676a823743d1f598bec9db85d171b9938b289ec568499c53c655) by a company whose owner uses a demo account. Creating a company, sending payments and withdrawing haven't been run with a wallet extension yet, and the other wallets haven't been run at all. Albedo, Rabet, Ledger, Trezor and HOT are not offered: their modules cannot sign messages, only reach testnet unreliably, or use a popup that the cross-origin isolation needed by the in-browser prover blocks. xBull and LOBSTR are not offered because of the licences of their connector packages.
- The public RPC keeps events for about 7 days, so the server copies each company's events to its own database about every half hour. They hold what is already public on chain, and each browser still checks the balance it rebuilds against the chain. Events the network had already dropped before a company's copy began can't be recovered.
- Holders are G-accounts. Passkey smart accounts were not attempted.
- **The SIP** spends public tUSDC, so each buy shows its amount on chain. Its prices are simulated, and the Soroswap testnet pools have no arbitrage, so pool prices drift a little with every buy. No wallet extension has signed its transactions yet. On Vercel the keeper runs only once `LEDGERLINE_SIP_KEEPER_SECRET` and the two feed keys are set.
- Claude extraction has unit tests with a stubbed client: schema normalisation, the non-USD confidence cap, and refusal fallback. It was not run against the live API during development, because no API key was available there; the live site has used it since 24 December 2026. The rule-based path is what the tests and the specimen checks exercise.

## Repository

```
apps/web          React app (Vite, Tailwind)
apps/api          Hono API, SQLite, scheduler, operator payments, audit anchoring
packages/core     wallet, workspace helpers, policy engine, audit chain (shared)
contracts/        AuditAnchor, SealedPay, the SIP and the lending pool (Rust), the SIP test mocks, prebuilt wasm for all contracts
scripts/          judge.ts, sealed-pay.ts, judge-sip.ts, judge-invest.ts, judge-sponsor.ts, deploy-testnet.ts, sip-setup.ts, sip-lib.ts, keep-contracts.ts, build-vercel.ts, test-invoices/
deployments/      canonical, live-site and SIP deployments, and the evidence runs
docs/             ARCHITECTURE.md, SECURITY.md, two-person-signing.md, DEMO.md, AI-AGENTS.md, INVESTING-PLAN.md, SIP-SPEC.md, LEND-SPEC.md, FINDINGS.md, ALERTS.md, CHANGES-2026-12-22.md (state of 22 December), test-invoices/
```

Third-party code: OpenZeppelin `stellar-contracts` (MIT) and `stellar-confidential-token-sdk` (MIT), both used as pinned dependencies. The notices for everything the web app ships are in [third-party-notices.txt](apps/web/public/third-party-notices.txt).
