# Build spec: adjustable SIP

**Status: built on testnet (21 December 2026).** Contract `contracts/sip`, setup `pnpm sip:setup`, keeper `/api/cron/sip`, Invest screen `/invest`. `pnpm judge:sip` passed 18 of 18 checks: [deployments/sip-run.json](../deployments/sip-run.json). Test assets and simulated prices only. Buying and selling once, lending and borrowing are in [LEND-SPEC.md](LEND-SPEC.md). Owner: growth. Background and the hacks behind these rules: [INVESTING-PLAN.md](INVESTING-PLAN.md).

An employee sets up a recurring buy of a stock or commodity token from their own money, and can change or stop it at any time. Everything runs on testnet with **clearly labelled test assets**, because we found no listed stock tokens or stock price feeds on Stellar.

## Three facts that shape the design

1. **The buy is public.** A swap needs ordinary tokens, so the money must leave the confidential balance first and the amount becomes visible. Say so on the screen.
2. **A keeper cannot unwrap for the employee.** Unwrapping needs a proof made with the employee's keys. So the employee unwraps first, and the plan spends their public tUSDC. Unwrapping several periods at once means fewer prompts.
3. **A recurring buy needs a standing allowance.** The employee approves the SIP contract for a capped total with an expiry. This is the one exception to "nothing left approved", and it is safe only because the contract can do a single thing with it: buy the signed asset and deliver it to the same employee. Testnet's longest expiry is 3,110,400 ledgers, about 180 days, so longer plans need renewing.

## Contract: `contracts/sip`

No admin and no upgrade function. The venue, both price feeds and the list of assets are fixed when it is deployed; changing them means a new contract that employees choose to move to. A hacked admin key therefore cannot point a plan at a fake venue.

| Function | Signed by | Does |
| --- | --- | --- |
| `create(owner, terms) -> id` | employee | Stores a plan |
| `update(id, terms)` | employee | Changes any term, from the next run |
| `skip_next(id)`, `pause(id)`, `resume(id)`, `cancel(id)` | employee | `cancel` is final |
| `execute(id)` | nobody; anyone may call | Makes one buy, if every rule below passes |
| `plan(id)`, `quote(id)` | nobody | Read only. `quote` says whether a run would pass and, if not, why |

`terms`: `asset`, `amount` per run, `period_secs`, `start_at`, `end_at`, `max_slippage_bps`, optional `max_price`, optional `step_up_bps` per year with a `max_amount` ceiling.

The employer has no function here. They cannot create, change, stop or see more of a plan than the public can.

### Rules for `execute`

1. The plan is active, started and not ended.
2. **One run per period.** Period number = `(now - start_at) / period_secs`, and it must be later than the last one used. Missed periods are not caught up, so a stalled keeper cannot cause several buys at once.
3. **Both feeds must agree.** Each price is positive and fresh, and the two differ by no more than a fixed limit. Otherwise refuse.
4. Work out `min_out`, rounded **up**: `amount / lower price`, less `max_slippage_bps`. The lower price asks more of the venue.
5. If `max_price` is set, `min_out` is at least `amount / max_price`. This limits what was really paid, not only what the feeds say.
6. Save the period as used **before** calling any other contract.
7. Pull exactly `amount`, swap on the fixed venue and deliver to the employee.
8. **Measure what the employee actually received.** If it is less than `min_out`, fail, which undoes everything. Never trust the number the venue returns.
9. Nothing stays in the contract after a run.

A refused run changes nothing, so the keeper can retry later in the same period.

The first buy of a new plan is due at once, so the Invest screen creates a plan only when the person's public tUSDC covers it. That check is in our screen, not in the contract.

Regulated stock tokens may refuse a holder who is not verified. In that case the transfer fails and the whole run is undone.

## Keeper

Follow the payroll cron (`/api/cron/payroll` in `apps/api/src/vercel.ts`, guarded by `CRON_SECRET`): ask `quote` for each due plan, then submit `execute`. Its key holds only XLM for fees. If it is stolen, the worst it can do is run a due buy on the employee's own terms, or not run it.

**Pool upkeep.** With the optional liquidity key, the keeper also trades a Soroswap pool back to the feeds when it is more than 0.25% off, using the project's own test tokens. One-off buys on the same screen push these small pools, and a pushed pool makes due buys fail rule 8. A real market would not need this. See [LEND-SPEC.md](LEND-SPEC.md#running-it).

Any `sip_plans` table is a cache for the screens. The chain is the record; AGENTS.md rules out balances kept elsewhere.

## Screens

- **Employee:** new plan, next buy, what was bought, and Edit, Skip next, Pause and Stop within one tap. Show the reason when a buy was skipped.
- **Always visible:** one line saying these are test assets with simulated prices, not real shares, and that everything here is public; and the remaining allowance with its expiry.
- **Employer:** nothing.
- Update the `sip` entry in `/api/modules` (`apps/api/src/routes/misc.ts`). It describes confidential transfers to a savings account, which is not this design.

## Test setup

- Two or three test assets with names that cannot be mistaken for real ones, such as `tGOLD-TEST`.
- Two mock price feeds that the tests can set. Use the SEP-40 interface so that real feeds can replace them.
- A small mock venue, or a Soroswap testnet pool we fund ourselves.

## Done when

`pnpm judge:sip` runs one honest buy on testnet and shows each of these being refused:

| Attack | Expected |
| --- | --- |
| Price moved 100 times up, or down, on one feed | Refused: feeds disagree |
| One feed stopped updating | Refused: stale |
| Venue returns less than `min_out`, or lies about it | Refused, money returned |
| Keeper runs the same period twice | Refused |
| Keeper runs after `pause`, `cancel` or `end_at` | Refused |
| Employer or stranger calls `update` | Refused: not signed by the employee |
| Three missed periods, then a run | One buy only |

Plus unit tests for rounding, very small amounts and step-up at its ceiling.

**What the rules cannot stop:** if both feeds are wrong in the same way, the buy happens at a bad price. The loss is limited to one period's amount per plan. This is why the two feeds must not share a source.

## Decisions (21 December 2026)

1. **Venue: Soroswap testnet**, through its router, on pools Ledgerline creates and funds with the test assets and tUSDC. Judges see a real venue. A small mock venue exists only in the tests, for the "venue lies about the output" attack, deployed with its own SIP contract instance (the venue is fixed per instance).
2. **Limits:** feeds may disagree by at most **1%**; a price older than **10 minutes** is stale; default slippage is **1%**, adjustable per plan, with a hard ceiling of **3%** (`max_slippage_bps <= 300`) in the contract. The test assets' feeds are updated by our keeper around the clock, so there are no market hours on testnet. A real stock feed would need market-hours handling before mainnet.
3. **Periods: weekly, every 2 weeks and every 4 weeks**, as fixed seconds (604,800, 1,209,600 and 2,419,200). The screens say "every 4 weeks", never "monthly".

Get legal advice before this touches real money. See the legal section of the [plan](INVESTING-PLAN.md#legal-check-before-real-money).
