# Ledgerline

**Confidential payroll and expense reimbursements for companies that pay in stablecoins, on Stellar.**

Pay salaries and expense claims on Stellar with the amounts hidden. Small claims that pass every check are paid automatically, up to limits the owner sets. Anything over a limit goes to a person. The company's auditor can decrypt every amount and match it against the books, without trusting the server.

It runs on **Stellar testnet** with a test dollar, tUSDC. What the chain still shows is under [Privacy](#privacy-what-is-hidden-and-what-is-not).

[![CI](https://github.com/growthmindsetgg/ledgerline/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/growthmindsetgg/ledgerline/actions/workflows/ci.yml)

## Check it in five minutes

| To see | Do this |
| --- | --- |
| The product, without a wallet | Open [the demo](https://ledgerline-stellar.vercel.app/demo) and press **Set up a test company for me** (about two minutes) |
| A salary with its amount hidden | [Payment from the owner to Ana](https://stellar.expert/explorer/testnet/tx/d9259e2ea084c442c20f292615cc788cf63e6bfc96398d5c24e219eac12685cf) on a public explorer: sender and receiver show, the amount doesn't |
| A payment the owner didn't have to sign | [The operator pays Ana](https://stellar.expert/explorer/testnet/tx/8ccfea69c415cd92718048833bfb39924c711bcbec9dfd17f2a104bec15c784a) from a capped allowance |
| A private salary received in Freighter | [Paid to an employee on the live site](https://stellar.expert/explorer/testnet/tx/6f8ba30b2ce4676a823743d1f598bec9db85d171b9938b289ec568499c53c655) who joined with a Freighter wallet |
| One payment proved to an outsider | As Ana, **My wallet**, then **Prove a payment**. Check the saved file at [/verify-payment](https://ledgerline-stellar.vercel.app/verify-payment), signed out |
| Every step, run by yourself | `pnpm install && pnpm judge` (4 to 6 minutes, new transactions each time) |

More: [security work](#security-work), [what is ours, integrated and simulated](#integrated-vs-stubbed), and [current scope](#scope-and-limits).

## Try it live

**https://ledgerline-stellar.vercel.app**

- **Demo, no install.** [Open the demo](https://ledgerline-stellar.vercel.app/demo) and create a demo account (a fresh testnet key kept in your browser). Keep "Show the guided demo" ticked to have the steps beside you, or follow [docs/DEMO.md](docs/DEMO.md).
- **One click.** **Set up a test company for me** builds a funded company with an owner, an employee and an auditor, pays the employee privately and sets a 100 tUSDC expense allowance, all in real testnet transactions.
- **Your own wallet.** Choose **Sign in** and connect a wallet such as Freighter, set to Testnet. Employees need no XLM: the company pays their fees.
- **Live test.** [/proof](https://ledgerline-stellar.vercel.app/proof) runs the whole money flow on testnet in about two minutes, without signing in, with a link to each transaction.
- **How it works.** [/docs](https://ledgerline-stellar.vercel.app/docs) explains every part with diagrams, in plain words or technically. Company owners also get **Testing tools** (`/admin`), with 28 specimen invoice checks and the same live test.

Proofs are made in your browser tab: about 10 seconds to register and 15 to pay.

The live site runs on Vercel (web app plus one Node function), with Turso as its database and scheduled jobs for payroll, audit anchoring, recurring buys, unsafe loans and contract upkeep. It has its own copy of the contracts, listed under [Deployed contracts](#deployed-contracts-stellar-testnet). Claude reads receipts there, photos and text, so they are sent to Anthropic. Anyone can create a company on it, so treat everything on it as public test data.

## How to run

Requirements: Node 24 (22.13 minimum), pnpm 10, internet. No Rust and no API keys needed.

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

**On a fresh clone**, the first `pnpm judge` or `pnpm dev:api` deploys your own copy of the shared contracts to testnet. No admin keys are committed, and your copy funds the tUSDC faucet. This takes one to two minutes, once; later runs reuse it. Wait for the API to print `listening` before using the web app.

[docs/DEMO.md](docs/DEMO.md) is a 10-minute click-through playing owner, employee and auditor in one browser. More commands (tests, typecheck, environment variables) are in [AGENTS.md](AGENTS.md).

## What it does

| Area | What you can do | On chain? |
| --- | --- | --- |
| Company workspace | The owner deploys the company's own confidential tUSDC token and allowlist from the browser, and creates an auditor key. Roles: owner, manager, employee, auditor. Invite links. Two-step offboarding. | Yes |
| Treasury | Get test dollars, wrap them into the confidential balance, unwrap. Turn on **Automatic payments** for pay and claims: money set aside up to a cap and an end date, held on chain as an allowance the owner can change or take back. | Yes |
| Payroll | Salaries (encrypted at rest), pay runs, extra pay or a one-time deduction with a reason, a monthly schedule. Pay from the treasury (one proof per payslip), from the money set aside, or, with sealed claims and pay on, approve the whole run with one signature and the SealedPay contract pays exactly those people those amounts. | Yes |
| Expenses | Upload a receipt. Claude (or the built-in parser) reads it. The policy engine rejects, sends to review or approves, and approved claims are paid from the money set aside. Reviewers approve or reject with a reason. | Yes |
| Audit | Hash-chained activity log anchored on chain. The auditor decrypts every amount on the company token in their browser, sees each matched to a payroll or expense record, and can save that check as a CSV. | Yes |
| Prove a payment | Whoever was paid saves a file that proves the amount of one payment, for a landlord or a bank. Anyone can check it on a public page, in their own browser. The other payments stay private. | Checked against the chain |
| Reports | Monthly spend, six-month trend, CSV export of a month, software subscriptions tracker. | Off chain |
| Invest: buy, sell, lend, borrow | Buy or sell a test asset, lend tUSDC for interest, or borrow tUSDC against a test asset. Signed only by the person; the employer sees nothing. | Yes (testnet, test assets) |
| Invest: recurring buys (adjustable SIP) | An employee buys a test asset every 1, 2 or 4 weeks from their own tUSDC, and can edit, skip, pause, resume or stop at any time. Only the employee can change it. | Yes (testnet, test assets) |

## How approvals work

1. **The AI checks the claim.** Claude (`claude-opus-5-5`, structured outputs) reads the form fields, flags anything on a receipt that can't be real, checks that the claim is for work and compares it with the company's own written policy. It can turn a claim down or pass it to a manager. It never approves or pays one, and receipt text is treated as untrusted data.
2. **Fixed rules decide.** The policy engine in [`packages/core/src/policy.ts`](packages/core/src/policy.ts):
   - **Approves and pays** small claims that pass every check, within the limits the owner sets: per claim and per month for each category, and weekly and monthly caps for each person. The owner can lower the automatic amount, review everything, or have a share of claims checked at random.
   - **Sends to a person** anything over a limit, and anything doubtful: a missing or unreadable receipt, a likely duplicate, a bill split into parts, totals that don't add up, a shop or amount that doesn't match the receipt, something that can't be real, text aimed at the reviewer, and more.
   - **Rejects** personal spending, what the company's policy forbids, and duplicate receipts. An employee can ask a manager to look at a claim turned down as personal or against policy.
3. **People keep the last word.** Nobody can approve their own claim. Above an amount the owner sets (2,000 in a new company), only the owner can approve, with a wallet signature.
4. **Payment stays capped.** Automatic payments come from a confidential allowance the owner granted on chain: the expense operator can spend only that, and only until it expires. If the allowance runs short, the claim waits and is paid once there is enough. A failed payment is retried, never while an earlier attempt could still go through.

A check reads what a receipt says, so a convincing fake inside the limits can pass. The owner decides how much can be paid unseen: the limits, the money set aside and the random checks.

Full limits for the AI and the automated operators: [docs/AI-AGENTS.md](docs/AI-AGENTS.md).

## Security work

The team reviewed its own code and fixed what it found:

- **Security reviews and fixes**, including a red-team pass on payments and roles ([`d3f565a`](https://github.com/growthmindsetgg/ledgerline/commit/d3f565a)), a test and review round on expenses, payroll and browser security headers ([`6367506`](https://github.com/growthmindsetgg/ledgerline/commit/6367506)), serving the proving files from our own site with a hash check ([`cd695bd`](https://github.com/growthmindsetgg/ledgerline/commit/cd695bd)), and the 26 December security review ([`e3fb40c`](https://github.com/growthmindsetgg/ledgerline/commit/e3fb40c)).
- **Random attack tests for all four of our contracts**: thousands of right and wrong calls per run, checked against rules worked out separately from the contracts ([`860b4d7`](https://github.com/growthmindsetgg/ledgerline/commit/860b4d7)).
- **Testnet runs where forbidden actions must be refused**: `pnpm judge`, `pnpm judge:sealed`, `pnpm judge:sip`, `pnpm judge:invest` and `pnpm judge:sponsor`.
- **Spending limits enforced on chain**: automatic payments can't exceed the allowance the owner granted, and stop when it expires or is revoked.
- **Two-person signing**, optional: Stellar itself refuses the owner's transactions without a second signature. Without it, one owner key controls the company. See [docs/two-person-signing.md](docs/two-person-signing.md).
- **CI on every pull request and on `main`**: typecheck, app tests, contract tests and the site build ([workflow](.github/workflows/ci.yml)).

These are the team's own reviews. No outside audit has been done yet of our contracts, our app or the payment-proof circuit (the SDK's `disclose_recipient`). Threat model, keys and trust assumptions: [docs/SECURITY.md](docs/SECURITY.md).

## Privacy: what is hidden and what is not

- **Hidden on chain:** confidential balances and every payroll, reimbursement and operator payment amount.
- **Public on chain:** who paid whom, when, and the amounts of wraps and unwraps, so unwrapping a whole salary at once reveals it. Investing uses public tUSDC, so it is public too.
- **The auditor** of a company can read every amount on that company's token, and so can the owner, who makes and keeps the auditor key.
- **A payment proof** shows its one amount to anyone who has the file, and can be passed on. It proves which wallet was paid, not who is showing it.
- **The Ledgerline server** can read salaries, claims and receipts. It stores them encrypted with a server key (a changed policy limit is also written to the audit log in the clear, so the auditor sees which rules applied). It cannot move treasury funds. With AI reading on, as on the live site, receipts go to Anthropic.
- **The proofs:** the current OpenZeppelin proofs (confidential token v0.8.0) aren't zero-knowledge, so OpenZeppelin does not guarantee that amounts stay private ([package README](https://github.com/OpenZeppelin/stellar-contracts/blob/v0.8.0/packages/confidential/README.md)). Our verification keys match OpenZeppelin's v0.8.0 files, which include its fix for a known leak. Zero-knowledge support exists in the verifier and the token does not use it yet ([docs/FINDINGS.md](docs/FINDINGS.md)). Use test assets only.

Design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Measurements and roadmap: [docs/FINDINGS.md](docs/FINDINGS.md).

## Integrated vs stubbed

| Piece | Status |
| --- | --- |
| OpenZeppelin confidential token suite v0.8.0 (verifier, auditor registry, factory, compliant token, allowlist) | **Integrated**, deployed by us from the pinned tag |
| `stellar-confidential-token-sdk` (MIT, commit `aad1706`), bb.js 0.87.0 | **Integrated**, proofs made in the browser and in Node |
| AuditAnchor contract | **Ours**, Rust |
| SealedPay contract ([`contracts/sealed-pay`](contracts/sealed-pay/src/lib.rs)) | **Ours**, Rust, with random attack tests. Optional per company (Treasury, **Sealed claims and pay**). Pays a payslip or a claim only for the exact hidden amount and payee that an authorised person approved on chain, once. Once a claim is filed and signed, the server cannot change its amount or payee; against a swapped claim or approver, the app shows full addresses to check before signing ([what it covers](docs/SECURITY.md#sealed-claims-what-a-hacked-server-can-and-cannot-do)). `pnpm judge:sealed` runs it on testnet, attacks included, in 2 to 5 minutes. |
| Network fees paid by the company | **Ours, on testnet.** Employees and managers never need XLM: a fee account per company opens their account and pays every fee, with daily limits. On testnet Friendbot fills it; on a real network the company would. `pnpm judge:sponsor` shows it, and the refusals. |
| Claude receipt extraction | **Integrated, optional.** Used when `ANTHROPIC_API_KEY` is set, as on the live site; otherwise a rule-based parser reads text receipts and digital PDFs. The deterministic receipt checks run on that text, or on the model's transcript for photos. |
| tUSDC | Classic Stellar asset plus its SAC, issued by our deployment so anyone can use the faucet. Circle's testnet USDC is not used. |
| Hosting | **Vercel** (static web app, one Node function, five crons) with **Turso** (libSQL) storage. Locally the same API runs as a Node server on `node:sqlite`. See [AGENTS.md](AGENTS.md#hosting-on-vercel). |
| Adjustable SIP (recurring buys) | **Ours, on testnet.** Rust contract `contracts/sip` (no admin, no upgrade) swapping on **Soroswap testnet**, with two mock SEP-40 price feeds. The assets (`tGOLDTEST`, `tSILVERTEST`, `tSTOCKTEST`) are test assets we issue; their prices are **simulated**, not real market data. Spec: [docs/SIP-SPEC.md](docs/SIP-SPEC.md). |
| Lending pool ([`contracts/lend`](contracts/lend/src/lib.rs)) | **Ours, on testnet.** Rust, no admin, no upgrade. Loans against the same test assets and **simulated** prices. Spec: [docs/LEND-SPEC.md](docs/LEND-SPEC.md). `pnpm judge:invest` runs every action and refusal on testnet. A job closes unsafe loans every two minutes. |
| Partner lending or yield, real tokenized stocks | **Not integrated.** `GET /api/modules` documents each interface. Design: [docs/INVESTING-PLAN.md](docs/INVESTING-PLAN.md). |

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

## Scope and limits

- **Test network.** Ledgerline uses test money, and investment prices are simulated.
- **Wallets.** With Freighter, an employee has joined on the live site ([private balance registration](https://stellar.expert/explorer/testnet/tx/cb3d5002bc14f41f59e59887b0bc66141a80765b3f9076346112af18c2bc4648), fees paid by the company) and received a [private salary](https://stellar.expert/explorer/testnet/tx/6f8ba30b2ce4676a823743d1f598bec9db85d171b9938b289ec568499c53c655). Sign-in, company creation, registration and wrapping have run with a development wallet that signs the same way. Hana, Klever, OneKey and Bitget are offered through Stellar Wallets Kit and are not yet verified. A wallet must sign transactions and SEP-53 messages, because private keys are derived from a signature.
- **Demo accounts** keep their key in the browser, so one browser can play every role.
- **Accounts** are standard Stellar G-accounts.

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
