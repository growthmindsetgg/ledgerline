# Ledgerline

**Companies pay salaries onchain without showing the amounts. Our AI agent helps settle small expense claims in seconds, and employees can invest automatically. Runs on Stellar testnet.**

[![CI](https://github.com/growthmindsetgg/ledgerline/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/growthmindsetgg/ledgerline/actions/workflows/ci.yml)

**[Open the app](https://ledgerline-stellar.vercel.app)** · **[Try the demo](https://ledgerline-stellar.vercel.app/demo)** · **[How it works](https://ledgerline-stellar.vercel.app/docs)** · **[Run the code](#run-it-yourself)**

## Why we built it

Companies want to pay salaries onchain, but public blockchains show everything. Anyone can see who gets paid, how much, and where the company is spending. That gives away salaries and strategy.

Expense claims are slow too. Employees spend their own money on company costs, then wait days or weeks for someone to check the receipt and pay them back. Once they are paid, they have no simple way to invest a little of it automatically.

## What Ledgerline does

Ledgerline is one place for a company to pay salaries, settle expense claims and help employees invest, all on Stellar.

### Confidential payroll

Companies pay salaries onchain without showing the amounts to the public.

- Pay everyone in one run, or set a monthly schedule.
- Add extra pay or a one-time deduction, with a reason.
- The company's auditor can still check every payment and match it to the books.
- An employee can prove one payment to a landlord or a bank without showing the others. Anyone can check the file on [this page](https://ledgerline-stellar.vercel.app/verify-payment).

![One payment, three views: the public sees no amount, the auditor and someone Ana chooses see 18.40](docs/images/one-payment-three-views.png)

### Faster expense claims

The company sets some money aside for claims, and a smart contract stops our system from paying out more than that.

- Our AI agent reads each receipt, looks for problems and checks the claim against the company's own policy.
- Small claims that pass every check are paid in about 20 seconds.
- Anything over a limit, or anything that looks wrong, goes to a manager, who must approve it before any money moves.
- Personal spending and repeat receipts are turned down, with the reason shown.

### Salary SIP

Employees can invest a fixed amount automatically every one, two or four weeks.

- They can change, skip, pause or stop it at any time. Only the employee controls it.
- They can also buy and sell, lend for interest, or borrow against what they hold.
- For now this uses test assets with made-up prices.

## A quick example

Olivia owns a company and sets aside 100 test dollars for claims.

1. **A coffee, 18.40.** Ana works for Olivia and claims a coffee with a client. Our AI agent reads the receipt, everything checks out, and Ana is paid without anyone lifting a finger. [See that payment on Stellar](https://stellar.expert/explorer/testnet/tx/cf92a51d56d3763fdd776d50c16bf3041bad8513042b5af9fcdc142ee7c6729d).
2. **A hotel, 400.96.** That is too big to pay automatically, so it goes to Olivia. She approves it, but only 81.60 is left in the money she set aside, so nothing is paid until she adds more or pays it herself.

![The hotel claim, approved but not paid because it is more than the money set aside](docs/images/hotel-claim.png)

## Try it

**The quick way, no wallet needed:**

1. Open [the demo](https://ledgerline-stellar.vercel.app/demo) and press **Set up a test company for me**. It takes about two minutes.
2. Switch to Ana and paste the coffee and hotel receipts from [this guide](docs/DEMO.md).
3. Switch to Olivia and approve the hotel.

**With your own testnet wallet:**

1. Install a Stellar wallet such as Freighter and switch it to Testnet.
2. Open [the sign-in page](https://ledgerline-stellar.vercel.app/start), connect your wallet and create a company.
3. Get free test dollars inside the app, then pay someone.

**Just want to see proof?** [The live test](https://ledgerline-stellar.vercel.app/proof) runs the whole money flow on testnet in about two minutes, without signing in, and links every transaction.

Anyone can use the live site, so please don't put real company data in it.

## See it on Stellar

- [A salary being paid](https://stellar.expert/explorer/testnet/tx/d9259e2ea084c442c20f292615cc788cf63e6bfc96398d5c24e219eac12685cf). You can see who paid whom, but not how much.
- [A payment the owner didn't have to sign](https://stellar.expert/explorer/testnet/tx/8ccfea69c415cd92718048833bfb39924c711bcbec9dfd17f2a104bec15c784a), made from the money set aside.
- [A salary paid to a Freighter wallet](https://stellar.expert/explorer/testnet/tx/6f8ba30b2ce4676a823743d1f598bec9db85d171b9938b289ec568499c53c655) on the live site.
- [All our contract addresses](#deployed-contracts-stellar-testnet)

## How the money stays safe

- **Small claims are approved automatically.** Our AI agent checks every claim. If nothing looks wrong and the claim is within the limits the owner set, it is approved and paid. Anything bigger goes to a manager.
- **The owner sets the limits.** There are limits for each kind of expense, and weekly and monthly limits for each person. The owner can change them, review everything, or have some claims checked at random.
- **The limits have the final say.** The AI agent can stop a claim or send it to a manager. It can't raise a limit or skip a check, so a message hidden in a receipt can't push a bigger payment through.
- **Our system can't touch the company's main funds.** It can only use the money set aside, and only until the date the owner picks. The owner can take it back at any time.
- **Nobody approves their own claim.** Very large claims need the owner's own signature.
- **Approved means approved.** We wrote a smart contract called SealedPay that pays the approved person the approved amount, once. Owners can turn it on for payroll and for claims a manager approves.
- **Two people can guard the account.** Owners can turn on [two-person signing](docs/two-person-signing.md), so one stolen key isn't enough. Without it, the owner's key controls the company.

**Fake receipts are checked and limited.** In our latest test, 57 of 62 made-up receipts were stopped ([full results](docs/test-invoices/README.md)). For a fake that looks perfect, the limits protect the company: only small claims are paid automatically, and anything over the limit goes straight to a manager.

The exact rules are in [what our AI agent can and can't do](docs/AI-AGENTS.md).

## Security work

**We did our own security review and fixed problems it found.**

- **The app:** we attacked our own payments and roles, and closed gaps we found ([`d3f565a`](https://github.com/growthmindsetgg/ledgerline/commit/d3f565a), [`6367506`](https://github.com/growthmindsetgg/ledgerline/commit/6367506), [`cd695bd`](https://github.com/growthmindsetgg/ledgerline/commit/cd695bd), [`e3fb40c`](https://github.com/growthmindsetgg/ledgerline/commit/e3fb40c)).
- **Smart contracts:** we ran thousands of random attacks against all four contracts we wrote ([`860b4d7`](https://github.com/growthmindsetgg/ledgerline/commit/860b4d7)).
- **On Stellar itself:** our test runs try forbidden payments on testnet and check that each one is refused.
- **Every change:** GitHub runs our app and contract tests automatically ([workflow](.github/workflows/ci.yml)).

There hasn't been an outside audit yet. The full picture is in [docs/SECURITY.md](docs/SECURITY.md).

## Privacy: what is hidden and what is not

| | Who can see it |
| --- | --- |
| Salary and claim amounts, private balances | The person paid, the owner, the company's auditor and, for claims, the managers who review them. Not the public. |
| Who paid whom, and when | Everyone |
| Money moved into or out of a private balance | Everyone, amount included |
| Investing | Everyone, amount included |
| One payment an employee chose to prove | Anyone they give the file to |

- **Our server** can read salaries, claims and receipts, because it has to run payroll and check claims. It stores them encrypted. On the live site, receipts go to an outside AI service to be read ([details](docs/AI-AGENTS.md)).
- **The privacy technology** is OpenZeppelin's confidential token, version 0.8.0. It is an early version that isn't zero-knowledge yet, so [OpenZeppelin doesn't guarantee that amounts stay private](https://github.com/OpenZeppelin/stellar-contracts/blob/v0.8.0/packages/confidential/README.md). That is one reason Ledgerline uses test money only. More in [docs/FINDINGS.md](docs/FINDINGS.md).

## Who built it

We are two builders, and we started on 17 December 2026.

- **[growthmindsetgg](https://github.com/growthmindsetgg)** built the app, the website, the server and the design.
- **[Kurogane](https://github.com/Cloakie47)** (Cloakie47 on GitHub) built the payment contract, the security fixes, the spending rules and the checks on expense claims.

The code is public and free to use under the [MIT license](LICENSE).

---

# For developers

## Run it yourself

You need Node 24 (22.13 minimum), pnpm 10 and an internet connection. No Rust and no API keys.

```sh
pnpm install
pnpm judge
```

`pnpm judge` runs the full payment flow on testnet with real proofs and prints every transaction. It takes 4 to 6 minutes, and fails if any step fails or any forbidden payment gets through.

To open the app on your computer:

```sh
pnpm dev:api     # terminal 1, wait until it prints "listening"
pnpm dev:web     # terminal 2, then open http://localhost:5173
```

The first run sets up your own copy of the shared contracts on testnet, which takes one to two minutes.

| Command | What it tests on testnet |
| --- | --- |
| `pnpm judge:sealed` | SealedPay, attacks included |
| `pnpm judge:sip` | Automatic investing, attacks included |
| `pnpm judge:invest` | Buying, selling, lending and borrowing |
| `pnpm judge:sponsor` | The company paying its employees' network fees |

[docs/DEMO.md](docs/DEMO.md) is a 10-minute walk through the app. More commands and settings are in [AGENTS.md](AGENTS.md).

## Integrated vs stubbed

What we wrote, what we built on, and what is simulated:

| Piece | Status |
| --- | --- |
| SealedPay ([`contracts/sealed-pay`](contracts/sealed-pay/src/lib.rs)) | **Ours**, Rust. Optional for each company. Pays only the exact hidden amount and person that were approved on chain, once ([what it covers](docs/SECURITY.md#sealed-claims-what-a-hacked-server-can-and-cannot-do)). |
| AuditAnchor | **Ours**, Rust. Stores a fingerprint of the activity log on chain, so later changes to the log show up. |
| Automatic investing ([`contracts/sip`](contracts/sip)) | **Ours**, Rust, no admin and no upgrades. Buys through **Soroswap testnet**. The assets are test assets and their prices are **simulated**. [Spec](docs/SIP-SPEC.md). |
| Lending pool ([`contracts/lend`](contracts/lend/src/lib.rs)) | **Ours**, Rust, no admin and no upgrades. Same test assets and **simulated** prices. [Spec](docs/LEND-SPEC.md). |
| Spending rules ([`policy.ts`](packages/core/src/policy.ts)) | **Ours.** Fixed rules that approve, send to a manager or turn down each claim. |
| Network fees paid by the company | **Ours.** Employees never need XLM. A fee account for each company pays, with daily limits. Testnet's free faucet fills it. |
| Confidential token v0.8.0 (verifier, auditor registry, factory, token, allowlist) | **Integrated** from OpenZeppelin, deployed by us |
| `stellar-confidential-token-sdk` (MIT, commit `aad1706`) and bb.js 0.87.0 | **Integrated.** Proofs are made in your browser: about 10 seconds to register and 15 to pay. |
| AI receipt reading | **Integrated, optional.** On for the live site. Without an API key, a simple built-in reader handles text receipts and digital PDFs. |
| Wallets | **Integrated** through Stellar Wallets Kit. With Freighter, an employee has [joined](https://stellar.expert/explorer/testnet/tx/cb3d5002bc14f41f59e59887b0bc66141a80765b3f9076346112af18c2bc4648) and been paid on the live site. The owner's steps were tested with a development wallet. Hana, Klever, OneKey and Bitget are offered but not yet tested. |
| tUSDC | **Test dollar** issued by us, so anyone can get some. Not Circle's testnet USDC. |
| Hosting | **Vercel**, with **Turso** as the database ([setup](AGENTS.md#hosting-on-vercel)) |
| Real tokenized stocks, partner lending | **Not integrated.** [Plan](docs/INVESTING-PLAN.md). |

How it all fits together: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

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

[`deployments/sip-run.json`](deployments/sip-run.json) is a full `pnpm judge:sip` run (24 December 2026: 18 of 18 checks passed). Each attack was sent to testnet and refused there.

<details>
<summary><b>See every buy and refused attack</b></summary>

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

</details>

### Evidence run

[`deployments/judge-run.json`](deployments/judge-run.json) is a full `pnpm judge` run against the canonical deployment. It ran on 17 December 2026: 27 transactions in 234 seconds.

<details>
<summary><b>See the main steps</b></summary>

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

</details>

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
