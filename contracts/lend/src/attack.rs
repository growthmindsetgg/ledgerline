//! Random attacks on the pool. Four people try thousands of supplies, withdrawals, loans, repayments,
//! liquidations, gifts, price moves and broken feeds, with amounts at the exact limits and nonsense ones.
//!
//! The checks below work out on their own whether each call must pass or must be refused, and then:
//! - a refused call changes nothing at all;
//! - the books equal the real balances and add up over all people;
//! - nobody gains by moving their own money around, and nobody else ever loses by it;
//! - a liquidation takes only what was paid plus the bonus, only from a loan past its limit;
//! - at the end everyone can leave, with every feed broken.
extern crate std;

use super::super::*;
use soroban_sdk::testutils::{Address as _, EnvTestConfig, Ledger};
use soroban_sdk::vec;
use std::{collections::BTreeMap, format, vec::Vec as List};

#[path = "../../attack_rng.rs"]
mod rng;
use rng::{steps, Rng, Trace};

const N: usize = 4;
const T0: u64 = 1_800_000_000;
const MAX: i128 = i128::MAX;

/// A plain token with any number of decimals.
mod coin {
    use soroban_sdk::{contract, contractimpl, Address, Env};
    #[contract]
    pub struct Coin;
    #[contractimpl]
    impl Coin {
        pub fn __constructor(env: Env, decimals: u32) {
            env.storage().instance().set(&0u32, &decimals);
        }
        pub fn decimals(env: Env) -> u32 {
            env.storage().instance().get(&0u32).unwrap()
        }
        pub fn balance(env: Env, id: Address) -> i128 {
            env.storage().instance().get(&id).unwrap_or(0)
        }
        pub fn mint(env: Env, to: Address, amount: i128) {
            let b = Self::balance(env.clone(), to.clone());
            env.storage().instance().set(&to, &(b + amount));
        }
        pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
            from.require_auth();
            assert!(amount >= 0);
            let f = Self::balance(env.clone(), from.clone());
            assert!(f >= amount);
            env.storage().instance().set(&from, &(f - amount));
            let t = Self::balance(env.clone(), to.clone());
            env.storage().instance().set(&to, &(t + amount));
        }
    }
}

/// A feed that says whatever it is told, or nothing.
mod feed {
    use super::super::super::{Asset, PriceData};
    use soroban_sdk::{contract, contractimpl, Env};
    #[contract]
    pub struct Feed;
    #[contractimpl]
    impl Feed {
        pub fn __constructor(env: Env, decimals: u32) {
            env.storage().instance().set(&0u32, &decimals);
        }
        pub fn decimals(env: Env) -> u32 {
            env.storage().instance().get(&0u32).unwrap()
        }
        pub fn set(env: Env, asset: Asset, price: Option<PriceData>) {
            env.storage().instance().set(&asset, &price);
        }
        pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
            env.storage().instance().get(&asset).unwrap_or(None)
        }
    }
}

/// Everything the pool and the tokens have written down.
#[derive(Clone, Debug, PartialEq)]
struct Books {
    pool: Pool,
    totals: List<Loan>,
    shares: List<i128>,
    loans: List<[Loan; 2]>,
    /// base, asset 0, asset 1 for each person, then for the pool itself.
    held: List<[i128; 3]>,
}

struct World {
    env: Env,
    lend: LendClient<'static>,
    id: Address,
    coins: [Address; 3],
    feeds: [Address; 2],
    people: List<Address>,
    base_dec: u32,
    dec: [u32; 2],
    feed_dec: [u32; 2],
    params: [MarketParams; 2],
    /// What each feed last said, for each asset.
    said: [[Option<(i128, u64)>; 2]; 2],
    /// Honest price of each asset, at 18 decimals.
    fair: [i128; 2],
    /// Tokens sent straight to the contract, which it must ignore.
    gifts: [i128; 3],
}

impl World {
    fn new(r: &mut Rng) -> World {
        // The live pool uses 7 decimals everywhere; the maths must hold for others too.
        let base_dec = r.pick(&[7, 7, 6, 9]);
        let dec = [r.pick(&[7, 7, 0, 2, 12]), r.pick(&[7, 7, 6, 9])];
        let feed_dec = [r.pick(&[14, 14, 7, 18]), r.pick(&[14, 14, 8])];
        // Now and then everyone has next to nothing: rounding tricks work best on tiny pools.
        let purse = if r.one_in(4) { 5_000 } else { 20_000 * 10i128.pow(base_dec) };
        World::with(r, base_dec, dec, feed_dec, purse)
    }

    fn with(r: &mut Rng, base_dec: u32, dec: [u32; 2], feed_dec: [u32; 2], purse: i128) -> World {
        let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();
        env.ledger().set_timestamp(T0);
        env.ledger().set_sequence_number(100);
        let coins = [base_dec, dec[0], dec[1]].map(|d| env.register(coin::Coin, (d,)));
        let feeds = feed_dec.map(|d| env.register(feed::Feed, (d,)));
        let unit = 10i128.pow(base_dec);
        let mut terms = |asset: &Address| {
            let liq = 1_000 + r.below(8_000) as u32;
            let most_bonus = (10_000 * 10_000 - 1) / liq - 10_000;
            MarketParams {
                asset: asset.clone(),
                ltv_bps: 1 + r.below(liq as u64 - 1) as u32,
                liq_bps: liq,
                bonus_bps: r.below(most_bonus.min(2_000) as u64 + 1) as u32,
                debt_cap: r.pick(&[500, 6_000, 1_000_000]) * unit,
                max_price: r.pick(&[150, 400, 100_000]) * unit,
            }
        };
        let params = [terms(&coins[1]), terms(&coins[2])];
        let id = env.register(Lend, (coins[0].clone(), feeds[0].clone(), feeds[1].clone(), vec![&env, params[0].clone(), params[1].clone()]));
        let people: List<Address> = (0..N).map(|_| Address::generate(&env)).collect();
        for p in &people {
            coin::CoinClient::new(&env, &coins[0]).mint(p, &purse);
            for a in 0..2 {
                coin::CoinClient::new(&env, &coins[a + 1]).mint(p, &(1_000 * 10i128.pow(dec[a])));
            }
        }
        let mut w = World {
            lend: LendClient::new(&env, &id),
            env,
            id,
            coins,
            feeds,
            people,
            base_dec,
            dec,
            feed_dec,
            params,
            said: [[None; 2]; 2],
            fair: [80 * WAD, 25 * WAD],
            gifts: [0; 3],
        };
        w.honest_feeds(r);
        w
    }

    fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }

    fn say(&mut self, feed: usize, asset: usize, what: Option<(i128, u64)>) {
        self.said[feed][asset] = what;
        let data = what.map(|(price, timestamp)| PriceData { price, timestamp });
        feed::FeedClient::new(&self.env, &self.feeds[feed]).set(&Asset::Stellar(self.coins[asset + 1].clone()), &data);
    }

    /// Both feeds near the fair price, now. Each is up to 0.45% off, as real ones are.
    fn honest_feeds(&mut self, r: &mut Rng) {
        for f in 0..2 {
            for a in 0..2 {
                let seen = self.fair[a] / 10_000 * (10_000 + r.below(46) as i128);
                self.say(f, a, Some((seen / 10i128.pow(18 - self.feed_dec[f]), self.now())));
            }
        }
    }

    /// The price the pool may use now, at 18 decimals: both feeds sane, fresh and within 1%, then the lower.
    fn price(&self, asset: usize) -> Option<i128> {
        let mut seen = [0i128; 2];
        for f in 0..2 {
            let (p, at) = self.said[f][asset]?;
            if p <= 0 || at > self.now() || at + 600 < self.now() || p / 10i128.pow(self.feed_dec[f]) > 1_000_000_000_000 {
                return None;
            }
            seen[f] = p * 10i128.pow(18 - self.feed_dec[f]);
        }
        let (lo, hi) = (seen[0].min(seen[1]), seen[0].max(seen[1]));
        (hi - lo <= lo / 100).then_some(lo)
    }

    fn books(&self) -> Books {
        let holders: List<Address> = self.people.iter().cloned().chain([self.id.clone()]).collect();
        let mut held = std::vec![[0; 3]; N + 1];
        for (c, coin) in self.coins.iter().enumerate() {
            self.env.as_contract(coin, || {
                for (i, h) in holders.iter().enumerate() {
                    held[i][c] = self.env.storage().instance().get(h).unwrap_or(0);
                }
            });
        }
        self.env.as_contract(&self.id, || {
            let s = self.env.storage();
            Books {
                pool: s.instance().get(&DataKey::Pool).unwrap(),
                totals: self.coins[1..].iter().map(|c| s.instance().get(&DataKey::Totals(c.clone())).unwrap()).collect(),
                shares: self.people.iter().map(|p| s.persistent().get(&DataKey::Shares(p.clone())).unwrap_or(0)).collect(),
                loans: self
                    .people
                    .iter()
                    .map(|p| [1, 2].map(|c| s.persistent().get(&DataKey::Loan(p.clone(), self.coins[c].clone())).unwrap_or_default()))
                    .collect(),
                held,
            }
        })
    }

    /// a * b * c * d / (e * f), rounded down.
    fn ratio(&self, up: [i128; 4], down: [i128; 2]) -> i128 {
        let mul = |xs: &[i128]| xs.iter().fold(I256::from_i32(&self.env, 1), |n, x| n.mul(&I256::from_i128(&self.env, *x)));
        mul(&up).div(&mul(&down)).to_i128().unwrap()
    }

    /// The books with interest added up to now, worked out from the rate curve in docs/LEND-SPEC.md.
    fn grown(&self, b: &Books) -> Books {
        let mut b = b.clone();
        let secs = self.now() - b.pool.accrued_at;
        if secs > 0 && b.pool.scaled_debt > 0 {
            let debt = self.ratio([b.pool.scaled_debt, b.pool.index, 1, 1], [WAD, 1]);
            let used = if debt > 0 { self.ratio([debt, WAD, 1, 1], [debt + b.pool.cash, 1]) } else { 0 };
            let (pct, kink) = (WAD / 100, WAD / 100 * 80);
            let rate = if used <= kink { pct + self.ratio([5 * pct, used, 1, 1], [kink, 1]) } else { 6 * pct + self.ratio([44 * pct, used - kink, 1, 1], [WAD - kink, 1]) };
            b.pool.index += self.ratio([b.pool.index, rate, secs as i128, 1], [WAD, 31_536_000]);
        }
        b.pool.accrued_at = self.now();
        b
    }

    /// Value of `amount` of an asset times `bps`, in base units, rounded down.
    fn worth(&self, asset: usize, amount: i128, price: i128, bps: u32) -> i128 {
        let base = 10i128.pow(self.base_dec);
        self.ratio([amount, price, base, bps as i128], [10i128.pow(self.dec[asset]) * 10_000, WAD])
    }

    fn debt(&self, b: &Books, who: usize, asset: usize) -> i128 {
        let l = &b.loans[who][asset];
        self.ratio([l.scaled_debt, b.pool.index, 1, 1], [WAD, 1]) + (l.scaled_debt > 0) as i128
    }

    fn assets(&self, b: &Books) -> i128 {
        b.pool.cash + self.ratio([b.pool.scaled_debt, b.pool.index, 1, 1], [WAD, 1])
    }

    fn supplied(&self, b: &Books, who: usize) -> i128 {
        self.ratio([b.shares[who], self.assets(b) + 1, 1, 1], [b.pool.supply_shares + 1_000, 1])
    }

    /// One person's base money: in hand, plus lent out, less owed.
    fn money(&self, b: &Books, who: usize) -> i128 {
        b.held[who][0] + self.supplied(b, who) - self.debt(b, who, 0) - self.debt(b, who, 1)
    }

    /// What every state of the pool must satisfy.
    fn check_books(&self, b: &Books) {
        let p = &b.pool;
        assert!(p.cash >= 0 && p.supply_shares >= 0 && p.scaled_debt >= 0 && p.index >= WAD, "negative books: {p:?}");
        assert_eq!(b.held[N][0], p.cash + self.gifts[0], "cash differs from the real balance");
        assert_eq!(p.supply_shares, b.shares.iter().sum::<i128>(), "shares do not add up");
        assert_eq!(p.scaled_debt, b.totals.iter().map(|t| t.scaled_debt).sum::<i128>(), "debts do not add up");
        for a in 0..2 {
            let t = &b.totals[a];
            assert_eq!(b.held[N][a + 1], t.collateral + self.gifts[a + 1], "collateral differs from the real balance");
            assert_eq!(t.collateral, b.loans.iter().map(|l| l[a].collateral).sum::<i128>(), "collateral does not add up");
            assert_eq!(t.scaled_debt, b.loans.iter().map(|l| l[a].scaled_debt).sum::<i128>(), "one asset's debts do not add up");
        }
        for l in b.loans.iter().flatten() {
            assert!(l.collateral >= 0 && l.scaled_debt >= 0);
            assert!(l.collateral > 0 || l.scaled_debt == 0, "a debt with nothing behind it");
        }
        let owed: i128 = (0..N).map(|p| self.supplied(b, p)).sum();
        assert!(owed <= self.assets(b), "lenders are owed {owed}, the pool has {}", self.assets(b));
    }

    /// The screens must say what the contract would do.
    fn check_views(&self, b: &Books, who: usize) {
        let v = self.lend.account(&self.people[who]);
        assert_eq!(v.supplied, self.supplied(b, who));
        for a in 0..2 {
            let l = v.loans.get(a as u32).unwrap();
            assert!((l.debt - self.debt(b, who, a)).abs() <= 1);
            assert!(l.price > 0 || l.price_reason != 0);
            if let Some(price) = self.price(a) {
                let past = self.debt(b, who, a) > self.worth(a, b.loans[who][a].collateral, price, self.params[a].liq_bps) + 2;
                assert!(!past || l.health_bps < 10_000, "a loan past its limit is shown as safe");
            } else {
                assert!((804..=807).contains(&l.price_reason));
            }
        }
        let p = self.lend.pool();
        assert_eq!((p.cash, p.supplied), (b.pool.cash, self.assets(b)));
    }
}

/// What the rules say about a call. `Edge` is within a unit or two of a limit, where either answer is fine.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Must {
    Pass,
    Refuse,
    Edge,
}

fn must(pass: bool) -> Must {
    if pass {
        Must::Pass
    } else {
        Must::Refuse
    }
}

/// `used` against `limit`, with `fuzz` units of rounding allowed below the limit but never above it.
fn within(used: i128, limit: i128, fuzz: i128) -> Must {
    if used > limit + 1 {
        Must::Refuse
    } else if used + fuzz <= limit {
        Must::Pass
    } else {
        Must::Edge
    }
}

fn both(a: Must, b: Must) -> Must {
    match (a, b) {
        (Must::Refuse, _) | (_, Must::Refuse) => Must::Refuse,
        (Must::Pass, Must::Pass) => Must::Pass,
        _ => Must::Edge,
    }
}

/// May this collateral back this debt?
fn covered(w: &World, asset: usize, collateral: i128, debt: i128, fuzz: i128) -> Must {
    let Some(price) = w.price(asset) else { return Must::Refuse };
    let m = &w.params[asset];
    if w.ratio([price, 10i128.pow(w.base_dec), 1, 1], [WAD, 1]) > m.max_price {
        return Must::Refuse;
    }
    if w.ratio([price, 10i128.pow(w.base_dec), 1, 1], [WAD, 1]) == m.max_price {
        return Must::Edge;
    }
    within(debt, w.worth(asset, collateral, price, m.ltv_bps), fuzz)
}

fn attack(run: u64) {
    let (seed, mut r) = Rng::for_run(run);
    let mut trace = Trace::new(seed);
    let mut w = World::new(&mut r);
    let mut done = BTreeMap::new();
    // What each person made in total by moving their own money around: rounding must never add up.
    let mut gained = [0i128; N];
    if !r.one_in(4) {
        w.lend.supply(&w.people[0], &(w.books().held[0][0] / 2));
    }

    for step in 0..steps(1_000) {
        trace.step = step;
        let raw = w.books();
        let b = w.grown(&raw);
        let who = r.below(N as u64) as usize;
        let a = r.below(2) as usize;
        let me = w.people[who].clone();
        let asset = w.coins[a + 1].clone();
        let (hand, mine, loan) = (b.held[who][0], w.supplied(&b, who), b.loans[who][a].clone());
        let debt = w.debt(&b, who, a);
        // A new debt rounds up by at most this much.
        let fuzz = 4 + b.pool.index / WAD;

        let mut liquidated = None;
        let choice = r.below(23);
        let (name, rule, passed) = match choice {
            0..=2 => {
                let amount = r.amount(hand / 3);
                trace.doing = format!("{who} supplies {amount}");
                let shares = if amount > 0 && amount <= hand { w.ratio([amount, b.pool.supply_shares + 1_000, 1, 1], [w.assets(&b) + 1, 1]) } else { 0 };
                ("supply", must(shares > 0), w.lend.try_supply(&me, &amount).is_ok())
            }
            3..=5 => {
                let edge = r.pick(&[mine, b.pool.cash, mine / 2]);
                let amount = if r.one_in(5) { MAX } else { r.amount(edge) };
                trace.doing = format!("{who} withdraws {amount} of {mine}, {} is free", b.pool.cash);
                let real = if amount == MAX { mine } else { amount };
                ("withdraw", must(real > 0 && real <= mine && real <= b.pool.cash), w.lend.try_withdraw(&me, &amount).is_ok())
            }
            6..=10 => {
                let have = b.held[who][a + 1];
                let lock = if r.one_in(3) { 0 } else { r.amount(have / 8) };
                let after = loan.collateral.saturating_add(lock.max(0));
                let limit = w.price(a).filter(|_| after < 1 << 90).map_or(1_000, |p| w.worth(a, after, p, w.params[a].ltv_bps));
                let edge = r.pick(&[limit - debt, limit - debt, limit - debt, b.pool.cash, w.params[a].debt_cap]);
                let amount = if r.one_in(5) { 0 } else { r.amount(edge) };
                trace.doing = format!("{who} locks {lock} of asset {a} and borrows {amount}, owing {debt}, limit {limit}");
                let mut rule = must(lock >= 0 && amount >= 0 && (lock > 0 || amount > 0) && lock <= have);
                if rule == Must::Pass && amount > 0 {
                    rule = must(amount <= b.pool.cash);
                    if rule == Must::Pass {
                        let everyone = w.ratio([b.totals[a].scaled_debt, b.pool.index, 1, 1], [WAD, 1]);
                        rule = both(within(everyone + amount, w.params[a].debt_cap, fuzz), covered(&w, a, after, w.debt(&b, who, a) - (debt > 0) as i128 + amount, fuzz));
                    }
                }
                ("borrow", rule, w.lend.try_borrow(&me, &asset, &lock, &amount).is_ok())
            }
            11..=14 => {
                let amount = if r.one_in(3) { 0 } else { r.amount(debt) };
                let unlock = match r.below(4) {
                    0 => 0,
                    1 => MAX,
                    _ => r.amount(loan.collateral),
                };
                trace.doing = format!("{who} repays {amount} of {debt} and unlocks {unlock} of {} (asset {a})", loan.collateral);
                let out = if unlock == MAX { loan.collateral } else { unlock };
                let mut rule = must(
                    amount >= 0 && unlock >= 0 && (amount > 0 || unlock > 0) && (amount == 0 || debt > 0) && amount <= hand && out <= loan.collateral && (unlock == 0 || out > 0),
                );
                if rule == Must::Pass && out > 0 && debt > 0 {
                    let left = debt - amount;
                    rule = if left <= 0 {
                        Must::Pass
                    } else if left <= 2 {
                        Must::Edge
                    } else {
                        covered(&w, a, loan.collateral - out, left - 1, fuzz + 1)
                    };
                    // One unit either side of repaying in full.
                    if amount == debt - 1 {
                        rule = Must::Edge;
                    }
                }
                ("repay", rule, w.lend.try_repay(&me, &asset, &amount, &unlock).is_ok())
            }
            15..=18 => {
                // Mostly go for a loan past its limit, else for one that exists.
                let mut targets: List<usize> = (0..N).filter(|p| b.loans[*p][a].scaled_debt > 0).collect();
                if let Some(price) = w.price(a) {
                    let past = |p: &usize| w.debt(&b, *p, a) > w.worth(a, b.loans[*p][a].collateral, price, w.params[a].liq_bps);
                    if targets.iter().any(past) && !r.one_in(5) {
                        targets.retain(past);
                    }
                }
                let owner = if targets.is_empty() || r.one_in(10) { r.below(N as u64) as usize } else { r.pick(&targets) };
                let (owed, locked) = (w.debt(&b, owner, a), b.loans[owner][a].collateral);
                let edge = r.pick(&[owed, owed / 2, hand]);
                let amount = r.amount(edge);
                trace.doing = format!("{who} liquidates {owner} (asset {a}) with {amount}: owes {owed}, locked {locked}, price {:?}", w.price(a));
                let rule = match w.price(a) {
                    Some(price) if amount > 0 && amount <= hand && owed > 0 => {
                        let limit = w.worth(a, locked, price, w.params[a].liq_bps);
                        // Refused at or below the limit, allowed above it.
                        if owed <= limit - 2 {
                            Must::Refuse
                        } else if owed > limit + 2 {
                            Must::Pass
                        } else {
                            Must::Edge
                        }
                    }
                    _ => Must::Refuse,
                };
                let result = w.lend.try_liquidate(&me, &w.people[owner], &asset, &amount);
                if let Ok(Ok((paid, seized))) = result {
                    liquidated = Some((owner, amount, paid, seized));
                }
                ("liquidate", rule, result.is_ok())
            }
            19 => {
                // Sent straight to the contract: a gift nobody can use, and no price moves.
                let c = r.below(3) as usize;
                let amount = (b.held[who][c] / 50).max(0);
                trace.doing = format!("{who} sends {amount} of coin {c} to the pool");
                coin::CoinClient::new(&w.env, &w.coins[c]).transfer(&me, &w.id, &amount);
                w.gifts[c] += amount;
                assert_eq!(w.supplied(&w.grown(&w.books()), who), mine);
                w.check_books(&w.books());
                continue;
            }
            20 => {
                trace.doing = "prices move".into();
                for i in 0..2 {
                    let move_pct = r.pick(&[97, 99, 101, 104, 85, 112, 60, 160, 10, 500]);
                    w.fair[i] = (w.fair[i] / 100 * move_pct).clamp(WAD / 1_000, 90_000 * WAD);
                }
                w.honest_feeds(&mut r);
                continue;
            }
            21 => {
                trace.doing = "feed trouble".into();
                let (f, now) = (r.below(2) as usize, w.now());
                let good = w.fair[a] / 10i128.pow(18 - w.feed_dec[f]);
                let said = match r.below(9) {
                    0 => None,
                    1 => Some((0, now)),
                    2 => Some((-good, now)),
                    3 => Some((good, now + 1)),
                    4 => Some((good, now - 601)),
                    5 => Some((good, now - 600)),
                    6 => Some((good * 100, now)),
                    7 => Some((good + good / 100, now)),
                    _ => Some((i128::MAX, now)),
                };
                w.say(f, a, said);
                continue;
            }
            _ => {
                let secs = r.pick(&[1, 5, 601, 86_400, 30 * 86_400, 400 * 86_400]);
                trace.doing = format!("{secs} seconds pass");
                w.env.ledger().set_timestamp(w.now() + secs);
                let later = w.grown(&raw);
                let grew = |x: &Books, y: &Books| (0..N).map(|p| w.supplied(y, p) - w.supplied(x, p)).collect::<List<_>>();
                assert!(grew(&b, &later).iter().all(|g| *g >= 0), "a lender lost money by waiting");
                let interest = w.assets(&later) - w.assets(&b);
                assert!(grew(&b, &later).iter().sum::<i128>() <= interest + N as i128, "lenders earned more than borrowers owe");
                w.check_views(&later, who);
                // Feeds usually keep up.
                if !r.one_in(4) {
                    w.honest_feeds(&mut r);
                }
                continue;
            }
        };

        // ----- after every call -----
        let auths = w.env.auths();
        let after = w.books();
        assert!(rule == Must::Edge || passed == (rule == Must::Pass), "the rules say {rule:?}, the pool {}", if passed { "allowed it" } else { "refused it" });
        w.check_books(&after);
        if !passed {
            assert_eq!(after, raw, "a refused call changed something");
            continue;
        }
        assert!(auths.len() == 1 && auths[0].0 == me, "signed by {auths:?}");
        *done.entry(name).or_insert(0) += 1;
        if rule == Must::Edge {
            *done.entry("at the edge").or_insert(0) += 1;
        }
        assert_eq!(after.pool.index, b.pool.index, "interest differs from the rate curve");
        for c in 0..3 {
            let sum = |x: &Books| x.held.iter().map(|h| h[c]).sum::<i128>();
            assert_eq!(sum(&after), sum(&b), "coins appeared or vanished");
        }
        if let Some((owner, offered, paid, seized)) = liquidated {
            check_liquidation(&w, &b, &after, who, owner, a, offered, paid, seized);
            let emptied = after.loans[owner][a].collateral == 0 && paid < w.debt(&b, owner, a);
            *done.entry(if emptied { "bad debt" } else if paid < offered { "capped" } else { "part" }).or_insert(0) += 1;
            continue;
        }
        for p in 0..N {
            if p == who {
                let change = w.money(&after, p) - w.money(&b, p);
                gained[p] += change;
                assert!(gained[p] <= fuzz, "{p} made {} out of nothing", gained[p]);
                let lost_to_rounding = fuzz + w.assets(&b) / (b.pool.supply_shares + 1_000);
                assert!(change >= -lost_to_rounding, "{p} lost {change}");
                for i in 0..2 {
                    assert_eq!(after.held[p][i + 1] + after.loans[p][i].collateral, b.held[p][i + 1] + b.loans[p][i].collateral, "collateral went missing");
                }
            } else {
                assert_eq!((after.shares[p], &after.loans[p], after.held[p]), (b.shares[p], &b.loans[p], b.held[p]), "someone else's money moved");
                assert!(w.supplied(&after, p) >= w.supplied(&b, p), "someone else lost money");
            }
        }
        if step % 5 == 0 {
            w.check_views(&after, who);
        }
    }

    // ----- everyone leaves, with every feed down -----
    trace.doing = "everyone leaves".into();
    for f in 0..2 {
        for a in 0..2 {
            w.say(f, a, None);
        }
    }
    for p in 0..N {
        for a in 0..2 {
            let owed = w.debt(&w.grown(&w.books()), p, a) + 100;
            coin::CoinClient::new(&w.env, &w.coins[0]).mint(&w.people[p], &owed);
            let l = w.books().loans[p][a].clone();
            if l.collateral > 0 {
                w.lend.repay(&w.people[p], &w.coins[a + 1], &if l.scaled_debt > 0 { owed } else { 0 }, &MAX);
            }
        }
    }
    for p in 0..N {
        let b = w.books();
        if w.supplied(&b, p) > 0 {
            w.lend.withdraw(&w.people[p], &MAX);
        }
        w.check_books(&w.books());
    }
    let end = w.books();
    assert!(end.pool.scaled_debt == 0 && end.totals.iter().all(|t| t.collateral == 0));
    // Shares too small to be worth one unit cannot be withdrawn, and may round up to one when the others leave.
    let stuck: List<i128> = (0..N).map(|p| w.supplied(&end, p)).collect();
    assert!(stuck.iter().all(|s| *s <= 1), "money left behind: {stuck:?}, {:?}", end.pool);
    std::println!("seed {seed}: {done:?}");
    // An attack that stops getting anywhere would pass without testing anything.
    for name in ["supply", "withdraw", "borrow", "repay"] {
        assert!(done.contains_key(name), "no {name} ever went through");
    }
}

/// A liquidation that went through: the price was usable, the loan was past its limit (checked by the caller),
/// and it took no more than it paid for.
#[allow(clippy::too_many_arguments)]
fn check_liquidation(w: &World, b: &Books, after: &Books, by: usize, owner: usize, a: usize, offered: i128, paid: i128, seized: i128) {
    let price = w.price(a).expect("liquidated without a usable price");
    let m = &w.params[a];
    let (owed, locked) = (w.debt(b, owner, a), b.loans[owner][a].collateral);
    let (left, still) = (w.debt(after, owner, a), after.loans[owner][a].collateral);
    let fuzz = 4 + b.pool.index / WAD;
    let value = w.worth(a, locked, price, 10_000);
    assert!(paid >= 0 && paid <= offered && paid <= owed, "paid {paid} of {offered}");
    assert_eq!(locked - still, seized);
    assert_eq!(b.pool.cash + paid, after.pool.cash);
    let fair = w.ratio([paid, 10_000 + m.bonus_bps as i128, 1, 1], [10_000, 1]);
    assert!(w.worth(a, seized, price, 10_000) <= fair + 2, "took {seized}, worth more than {paid} plus the bonus");
    let lost = if still == 0 { (owed - paid).max(0) } else { 0 };
    assert!(w.assets(after) >= w.assets(b) - lost - fuzz, "lenders lost more than the debt nobody could cover");
    if still > 0 {
        assert!(left >= owed - paid && left <= owed - paid + fuzz, "owed {owed}, paid {paid}, left {left}");
    } else {
        assert_eq!(left, 0);
    }
    // While the collateral covers the debt and the bonus: at most half at a time, and the loan gets safer.
    if w.ratio([value, 10_000, 1, 1], [10_000 + m.bonus_bps as i128, 1]) > owed {
        assert!(lost <= 1, "wrote off {lost} of a covered loan");
        assert!(owed <= 100 * 10i128.pow(w.base_dec) || paid <= owed / 2 + 1, "more than half at once");
        let value_left = w.worth(a, still, price, 10_000);
        assert!(w.ratio([left, value, 1, 1], [1, 1]) <= w.ratio([owed, value_left, 1, 1], [1, 1]) + (value + owed + 1) * 2 * fuzz, "the loan got riskier");
    }
    for p in 0..N {
        for i in 0..2 {
            if (p, i) != (owner, a) {
                assert_eq!(after.loans[p][i], b.loans[p][i], "another loan changed");
            }
        }
        if p != by {
            assert_eq!(after.held[p], b.held[p], "someone else's money moved");
        }
        assert_eq!(after.shares[p], b.shares[p]);
    }
    assert_eq!(after.held[by][0], b.held[by][0] - paid);
    assert_eq!(after.held[by][a + 1], b.held[by][a + 1] + seized);
}

macro_rules! runs {
    ($($name:ident: $run:expr),*) => { $(#[test] fn $name() { attack($run) })* };
}
// Separate tests, so they run side by side.
runs!(attack_1: 1, attack_2: 2, attack_3: 3, attack_4: 4, attack_5: 5, attack_6: 6, attack_7: 7, attack_8: 8);

/// The first lender puts in one unit and gifts the pool a fortune, hoping the next lender's shares round to nothing.
#[test]
fn the_first_lender_cannot_skew_the_share_price() {
    for (first, gift) in [(1, 1_000_000_000_000i128), (1_000, 7), (3, 99_999_999)] {
        let w = World::with(&mut Rng::for_run(1).1, 7, [7, 7], [14, 14], 1_000_000);
        let (thief, victim) = (&w.people[0], &w.people[1]);
        let coin = coin::CoinClient::new(&w.env, &w.coins[0]);
        coin.mint(thief, &gift);
        w.lend.supply(thief, &first);
        coin.transfer(thief, &w.id, &gift);
        w.lend.supply(victim, &12_345);
        assert_eq!(w.lend.withdraw(victim, &MAX), 12_345);
        assert_eq!(w.lend.withdraw(thief, &MAX), first);
    }
}

/// Lend everything out, let the collateral become worthless, write it all off, and start again. Lenders who come
/// after a wipe-out get their own money back. Each total wipe-out multiplies the number of shares by the pool's
/// size, so after about three of them it no longer fits and the empty pool takes no new money, but never loses any.
#[test]
fn a_wiped_out_pool_never_costs_the_next_lender() {
    let mut r = Rng::for_run(1).1;
    let mut w = World::with(&mut r, 7, [7, 7], [14, 14], 0);
    let unit = 10_000_000;
    let coin = coin::CoinClient::new(&w.env, &w.coins[0]);
    let (lender, borrower, bot) = (w.people[0].clone(), w.people[1].clone(), w.people[2].clone());
    let asset = w.coins[1].clone();
    coin::CoinClient::new(&w.env, &asset).mint(&borrower, &(10_000_000 * unit));
    coin.mint(&bot, &(3 * unit));
    for round in 0..10 {
        w.fair = [80 * WAD, 25 * WAD];
        w.honest_feeds(&mut r);
        coin.mint(&lender, &(100 * unit));
        if w.lend.try_supply(&lender, &(100 * unit)).is_err() {
            assert!(round >= 3, "the pool stopped working after {round} wipe-outs");
            assert_eq!(coin.balance(&lender), 100 * unit);
            assert_eq!((w.lend.pool().supplied, coin.balance(&w.id)), (0, 0));
            return;
        }
        w.lend.supply(&bot, &(3 * unit));
        let back = w.lend.withdraw(&bot, &MAX);
        assert!((3 * unit - 2..=3 * unit).contains(&back), "round {round}: lent 3, got {back} units back");
        coin.mint(&bot, &(3 * unit - back));
        let free = w.lend.pool().cash;
        w.lend.borrow(&borrower, &asset, &(500_000 * unit), &free);
        w.fair[0] = WAD / 100_000_000_000_000;
        w.honest_feeds(&mut r);
        w.lend.liquidate(&bot, &borrower, &asset, &unit);
        coin.mint(&bot, &(3 * unit - coin.balance(&bot)));
        w.check_books(&w.books());
    }
}
