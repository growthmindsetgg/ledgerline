# Build spec: buy, sell, lend and borrow

**Status: built on testnet (22 December 2026).** Contract `contracts/lend`, client code `packages/core/src/invest.ts`, setup `pnpm sip:setup` (the same command as recurring buys), Invest screen `/invest`, checks `pnpm judge:invest`. Test assets and simulated prices only. Not audited. Background: [INVESTING-PLAN.md](INVESTING-PLAN.md). Recurring buys: [SIP-SPEC.md](SIP-SPEC.md).

A person can buy or sell a test asset now, lend tUSDC for interest, borrow tUSDC against a test asset, and see all of it added up. Every figure on the screen is read from chain, again every 20 seconds while the page is visible and nothing is being signed. The database holds none of it.

**All of this is public.** Swaps and loans need ordinary tokens, so amounts leave the confidential balance first and anyone can see them. The screen says so.

## Buy and sell

One `swap_exact_tokens_for_tokens` call on the Soroswap testnet router, signed by the person's own wallet. There is no Ledgerline contract in between and nothing is approved, so no allowance is left behind.

- **Minimum received** is the stricter of two figures, each less the slippage: what the pool says it will pay, and what the price feeds say is fair. A buy uses the lower feed and a sale the higher. The pool's own estimate protects nothing if someone has just pushed the pool, which is why the feeds count too.
- The swap is refused if either feed is missing, older than 10 minutes or more than 1% from the other.
- Slippage is 1% unless changed, and at most 3%. **That ceiling is in our client code, not in a contract**: the router accepts any minimum. Someone who writes their own transaction can choose a worse one, for themselves only.
- The swap expires 5 minutes after it is prepared, by the ledger's clock.

## Lend and borrow: contract `contracts/lend`

No admin and no upgrade function. The tUSDC token, both feeds, the listed assets and every limit are fixed when it is deployed. Changing one means a new contract that people choose to move to.

| Function | Signed by | Does |
| --- | --- | --- |
| `supply(owner, amount)`, `withdraw(owner, amount)` | supplier | Lend tUSDC, or take it back with its interest |
| `borrow(owner, asset, lock, amount)` | borrower | Lock collateral, borrow, or both |
| `repay(owner, asset, amount, unlock)` | borrower | Repay, take collateral back, or both. Anything over the debt is returned |
| `liquidate(liquidator, owner, asset, amount)` | anyone, for themselves | Repay part of an unhealthy loan and take its collateral plus a bonus |
| `config()`, `pool()`, `account(owner)` | nobody | Read only |

### Rules

1. **One loan per person per asset.** Each stands on its own collateral, so a price gap in one asset cannot get a loan against another liquidated, and every loan has one exact liquidation price. The screen adds the loans up.
2. **Two feeds, the lower price.** Both must be positive, at most 10 minutes old and within 1% of each other. Otherwise nobody can borrow, take back collateral that backs a debt, or liquidate.
3. **Leaving never needs a price.** Lending, withdrawing a deposit, adding collateral, repaying, and closing a loan in full work while the feeds are down.
4. **A highest price per asset.** Above five times its starting price, an asset cannot be borrowed against. This bounds the damage when both feeds are wrong in the same direction.
5. **Interest accrues by the second** on an index. All of it goes to the people lending; the project takes nothing.
6. **The pool counts its own books**, never its token balance. Tokens sent straight to the contract change nothing, and nobody can get them out.
7. State is saved before any token moves. What arrives is measured, and anything but the exact amount undoes the call. Every rounding favours the pool.
8. **Bad debt is shared.** If liquidation uses up a loan's collateral, what is still owed is written off, and everyone lending loses their share of it.

### Limits

| | Borrow up to | Liquidated above | Liquidator's bonus | Ceiling for everyone |
| --- | --- | --- | --- | --- |
| tGOLDTEST | 60% | 75% | 5% | 500,000 tUSDC |
| tSILVERTEST | 50% | 65% | 7% | 250,000 tUSDC |
| tSTOCKTEST | 35% | 50% | 10% | 100,000 tUSDC |

- **Borrow rate:** 1% a year when nothing is borrowed, 6% when 80% of the pool is, 50% when all of it is.
- **Liquidation:** at most half the debt at a time, so a loan recovers instead of being emptied. The whole debt if it is 100 tUSDC or less, or if the collateral no longer covers the debt and the bonus.
- **Health** is the liquidation limit divided by the debt. At 1.00 the loan can be liquidated. The screen shows a word: At risk below 1.10, Watch below 1.35, Safe above. A loan at its maximum starts at 1.25 for gold, 1.30 for silver and 1.43 for the stock, so the first two start on Watch.

## Why not Blend

Checked on 22 December 2026 against Blend v2's source and its testnet pool. Our assets cannot be used there honestly:

- A pool can lend only while its insurance fund ("backstop") holds enough of Blend's own BLND token and USDC. We cannot issue BLND, so a pool of ours would stay in a status that forbids borrowing.
- A pool always has an admin who can change its status and its assets.
- It reads one oracle. Our rule is that two feeds must agree. The existing testnet pool `CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF` uses Blend's own mock oracle (`CAZOKR2Y5E2OSWSIBRVZMJ47RUTQPIGVWSAQ2UISGAVC46XKPGDG5PKI`) and only its admin can list an asset.

For real money the answer may be different: Blend is audited and has an insurance fund, and this contract has neither.

## Risks

**Stock as collateral.** The [plan](INVESTING-PLAN.md#3-lending-then-borrowing) advised against it. The product owner asked for it on testnet, so it is built with the strictest limits of the three. The reason for the advice stands: real stock markets close at night and at weekends while the chain keeps running. A price can open far below the liquidation price with nobody able to act in between. For a loan taken at the maximum, a fall of more than about 61% before anyone liquidates leaves the people lending with a loss. The simulated feeds run around the clock and never gap, so **testnet does not show this risk**. Before real money: refuse stock loans, or add market hours, much lower limits and a reserve that takes the first loss.

What the rules do not stop:

- **Both feeds wrong the same way.** Upwards, a borrower can take up to the ceilings above. Downwards, healthy loans are liquidated. Here one team runs both feeds; real ones must not share a source.
- **Nobody liquidates in time.** Our job does (below), every two minutes, but it is one server with one account. If it is down, out of tUSDC or without a price, an unhealthy loan waits for it or for anyone else.
- **All tUSDC is lent out.** A supplier then waits for repayments. The steep rate above 80% is what brings money back.
- **Prices stop.** With no fresh price there is no liquidation, and debts keep growing.
- **The contract cannot be fixed.** With no admin, a bug stays until people move to a new one.

## Running it

- **The keeper** (`apps/api/src/sip.ts`) refreshes both feeds. Without it, buying, selling and borrowing stop after 10 minutes, on purpose.
- **Pool upkeep.** Our Soroswap pools are small and nobody else trades them, so each buy leaves the price off the feeds, and later buys would be refused. When a pool is more than 0.25% off, the keeper trades it back using the project's own test liquidity. This makes the test market look deeper than it is. It needs the liquidity key: `LEDGERLINE_SIP_LIQUIDITY_SECRET`, or `.local/sip-<name>-secrets.json`. Without the key the rest still works, but pools drift.
- **Closing unsafe loans** (`apps/api/src/loans.ts`, every two minutes, a minute after the keeper). It finds borrowers in the pool's events, reads every loan from the ledger, and liquidates the unhealthy ones, the largest first, with the liquidity account's tUSDC. The contract still decides what is unhealthy, so the job can't touch a healthy loan. It stores borrowers' addresses, never amounts.
  - The pool's own total must match the loans it knows. A loan it missed is reported as a problem on the Testing tools page instead of being ignored. The network keeps events for about 7 days, so a job that was off for longer can miss one until that person borrows again.
  - It skips debts under 1 tUSDC, which cost more in fees than they protect.
  - The borrower, and nobody else, gets a notification when health falls below 1.10 and when part of the loan was closed.
  - The account ends up holding the assets it takes. The pool upkeep above sells them only as pools drift, so after a large fall it can run out of tUSDC. The job then reports it.
- **Seeded money.** Setup lends 200,000 tUSDC of the project's own and borrows 80,000 against 4,000 tGOLDTEST, so the pool has money to borrow and a rate above zero. That account is `lend.seededBy` in the deployment file.
- **Keeping the code alive.** Stellar charges rent for a contract's code. Setup pays for about 180 days in three steps, because it costs more than one transaction can carry: about 500 test XLM, from the deployer. In the last week calls top it up a day at a time and the caller pays, about 3 XLM. Rerunning setup before then renews it.
- **Resource headroom.** Transactions declare their cost from a simulation. One simulated in the same ledger as the pool's last change has no interest to add yet; the real one does, and failed for lack of budget. `withHeadroom` in `packages/core/src/sip.ts` adds room; unused fees are refunded. Any other client needs the same.

## Checks

`cargo test -p lend` (42 tests) covers rounding, interest, borrowing past the limit, taking back collateral that backs a loan, stale, missing and disagreeing feeds, prices 100 times up and down, liquidating healthy and unhealthy loans, and withdrawing more than the pool has free. It also makes 300 random moves by several people and checks after each that the pool can pay what it owes.

Random attacks (`contracts/lend/src/attack.rs`): four people try 8,000 supplies, withdrawals, loans, repayments, liquidations, gifts, price jumps and broken feeds per run, with amounts at the exact limits and nonsense ones. After each, the books must equal the real balances, a refused call must have changed nothing, and nobody may have gained by moving their own money around or lost by someone else's. `ATTACK_STEPS=5000 ATTACK_SEED=7 cargo test -p lend attack` runs longer and different ones.

The job that closes unsafe loans (`apps/api/src/loans.test.ts`) runs against a stand-in pool with the contract's rules: 6,000 rounds of random prices, loans, crashes and network failures. After each, no healthy loan may have changed and no unhealthy one may be left without a reported reason.

Known limit: if bad debt wipes out everything in the pool about three times over, the number of shares no longer fits and the empty pool takes no new supply. No money is lost by it.

`pnpm judge:invest --deployment local` does it on testnet with new accounts: buy, sell, lend, withdraw, borrow against two assets, repay, close, and each refusal. Then it attacks a second pool whose feeds it controls, and lets the job above find and close an unhealthy loan there. Results with transaction hashes go to `.local/invest-run-<name>.json`, or `deployments/invest-run.json` for the hosted deployment.
