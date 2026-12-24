# Investing plan: stocks, commodities, SIPs, lending and borrowing

**Status: a design, partly built on testnet with test assets and simulated prices.** It says what Ledgerline would build, what it would refuse to build, and why. Researched on 21 December 2026.

| Part | State on 22 December 2026 |
| --- | --- |
| Recurring buys | Built: [SIP-SPEC.md](SIP-SPEC.md) |
| Buy and sell at the market | Built, through Soroswap testnet: [LEND-SPEC.md](LEND-SPEC.md) |
| Lending and borrowing | Built with our own contract, because our assets cannot be used in a Blend testnet pool: [LEND-SPEC.md](LEND-SPEC.md#why-not-blend) |
| Limit orders | Not built |

## The short version

- Ledgerline should **route** orders and deposits, and never hold pooled money, set prices or decide who gets liquidated. That removes most ways lending protocols get drained.
- It does not remove all risk. As a router we still have to protect people from **bad prices**, **stolen approvals** and **a pool we sent them to failing**.
- Real listed stocks are not generally available on Stellar yet, so a demo has to use clearly labelled test assets.
- Build order: adjustable SIP first, limit orders second, lending third, borrowing last.

## How these protocols were really hacked

| Hack | What happened | What we take from it |
| --- | --- | --- |
| **Hylo**, Solana, 11 Dec 2026 | Hylo used two prices for one token: a live rate and a stored copy refreshed about every two days. With flash-loaned funds, the attacker sent 25,000 SOL to a staking pool, which raised the live rate 13%, then sold at the live price and bought at the stored one. The Earn Pool lost 9.86M hyUSD; the attacker kept about $5.2M. An audit had raised stale prices and it was not fixed. [Halborn](https://halborn.com/blog/post/explained-the-hylo-hack-december-2026), [Bitquery](https://bitquery.io/investigations/hylo-exploit-solana-stablecoin) | One price per trade, used for both sides. Never value a share by a balance anyone can top up. Fix every audit finding or write down why not. |
| **YieldBlox pool on Blend**, Stellar, 22 Feb 2026 | One trade in a nearly empty market pushed a treasury token to about 100 times its price. The oracle reported it, the pool accepted it as collateral, and about $10M was borrowed against it. The pool did limit price jumps, but only against the previous reading, and both readings were already manipulated. [Blockaid](https://blockaid.io/blog/73-quarantined-how-blockaid-and-stellar-validators-contained-a-10m-price-manipulation-attack), [Rekt](https://rekt.news/yieldblox-rekt) | Check that a market is deep enough, not only that its price is recent. Compare two independent sources. |
| **SwapNet**, via Matcha Meta, Jan 2026 | A swap router could be told to call any contract. Attackers made it spend tokens that users had approved without a limit: $13.4M. [The Block](https://www.theblock.co/news/defi/2026-01-26-matcha-meta-swapnet-incident-386986), [Verichains](https://blog.verichains.io/p/swapnet-exploit-analysis) | **This is the aggregator's own risk.** No unlimited approvals and no caller-chosen contract calls. |

A flash loan is not the bug. It is free capital for someone who has found a price they can move. The YieldBlox attack is described as a single ordinary trade.

Two things about Stellar help, but do not solve it. Contracts cannot be re-entered, and the classic order book cannot be traded from inside a contract call ([Soroswap docs](https://docs.soroswap.finance/01-concepts/aggregator)), so its price can't be moved and used in the same call. An attacker can still move it one ledger earlier, as at YieldBlox.

## Do we need protection if we only aggregate?

| Risk | Does it hit us? | What we do |
| --- | --- | --- |
| Our own pool drained with a flash loan | No, if we never hold a pool | Keep it that way: no Ledgerline vault, share token or price feed |
| Swap filled at a manipulated price | **Yes** | Every order carries a minimum amount out, checked in the contract against what actually arrived |
| Router tricked into spending approvals | **Yes** | Fixed list of venues in the contract; authorise the exact amount for one call. A SIP needs a standing allowance, so it is capped, expires, and can only buy the signed asset for its owner |
| A pool we route to gets drained | **Yes, the person loses the deposit** | Allowlist of pools, health checks before each deposit, a cap per pool, and a clear warning |
| Our server or keeper is hacked | **Yes** | It can only submit what the person already signed: this asset, this amount, this period, this price limit |

## 1. Adjustable SIP (build first)

Build spec with contract rules and tests: [SIP-SPEC.md](SIP-SPEC.md).

The employee signs a plan: asset, amount per period, how often, highest price or largest slippage, end date.

- **Adjustable:** they can change the amount, skip a month, pause or stop at any time. Only their own signature can change it; the employer cannot.
- **Each run:** a keeper submits the buy. The contract allows one run per period, up to the signed amount, at no worse than the signed price.
- **When the price looks wrong it skips.** It needs two independent feeds that agree and are recent, and a market that is open and deep enough. A missed buy is cheap; a manipulated one is not.
- **Funding:** from the employee's own public tUSDC, after they unwrap it. A keeper cannot unwrap for them. The employer never holds it.
- **Privacy limit:** a swap happens in public, so the amount invested becomes visible when it leaves the private balance. Buying for many employees in one batch would show only the total, but whoever runs the batch holds everyone's money and may be running a regulated fund. Leave it out of the first version.

## 2. Buy, sell and limit orders

- **Classic Stellar assets:** use the network's own order book. A limit order is a standard operation, the funds stay in the person's account, and no Ledgerline contract is involved.
- **Contract tokens** (regulated stock tokens are likely to be these): a small order contract. The person signs what they sell, the least they accept and an expiry. Anyone may fill it. The contract checks the amount received.
- A limit order cannot be filled below its price, so price manipulation can delay it but not rob it. **Market orders and SIP buys are the exposed ones**, because their limit has to come from a price feed.

Existing work to compare or reuse: [Parallax](https://github.com/parallaxtoken/parallax) (same hackathon; real stock tokens, delivered on Base) and [soroban-limit-orders](https://github.com/soroprime/soroban-limit-orders) (not audited).

## 3. Lending, then borrowing

- **Lending:** deposit into approved Blend pools only. Before each deposit read the pool's status, its insurance fund, how much is already borrowed and which collateral and price feed it uses. Refuse if any check fails. A [November 2026 list of Blend pools](https://whalehub.io/blog/blend-pools-stellar) shows several frozen or paused, so these checks matter.
- **Borrowing:** only by the account owner, never automatic. Require a wide safety margin and show the price at which they would be liquidated.
- **No stocks as collateral.** Stock markets close at night and at weekends while the chain keeps running, so the price can jump past the liquidation point with nobody able to act. *Overridden on testnet by the product owner: a test stock can back a loan, with the strictest limits. The risk is unchanged and testnet does not show it; see [LEND-SPEC.md](LEND-SPEC.md#risks). This advice still holds for real money.*
- A company's payroll money should not be lent by default.

## What can really be bought on Stellar today

| Asset | State |
| --- | --- |
| US stocks and ETFs held at DTC | DTC's service is planned to reach Stellar in the first half of 2027, subject to approvals ([DTCC](https://www.dtcc.com/news/2026/may/27/tokenization-service-to-connect-with-stellar-public-blockchain-as-dtc-advances-multi-chain-strategy)) |
| Tokenized funds | WisdomTree issues funds on Stellar, sold through its own app with its own checks |
| Gold | Matrixdock's XAUm is on Stellar, but thin: about $265K in its main pool and $4.8K traded a day in October 2026 ([WhaleHub](https://whalehub.io/blog/tokenized-gold)). That is the YieldBlox situation: do not price from that market |
| Stock price feeds | None found. Chainlink's Stellar list has nine feeds, one for gold and none for stocks ([WhaleHub](https://whalehub.io/blog/stellar-oracles)) |

## Legal check before real money

Offering stock trading or recurring investment to employees is regulated almost everywhere, often as broking or running a fund. India's SEBI has [warned about unauthorised platforms](https://www.corplawupdates.in/updates/sebi-warning-unlisted-securities-unauthorised-platforms-2026) for unlisted securities and about digital gold. We did not find its position on tokenized foreign stocks. Get legal advice for each country, or work through a licensed broker, before this leaves testnet.

## Tests each feature must pass

1. A manipulated price: 100 times up, 100 times down, held for several readings.
2. Two feeds that disagree, and a feed that has stopped.
3. A venue that returns less than it promised, or nothing.
4. A keeper that repeats a run, raises the amount or swaps the asset.
5. A caller who names a contract that is not on the list.
6. A pool that is frozen between the check and the deposit.
