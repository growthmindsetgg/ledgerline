extern crate std;

use super::*;
use soroban_sdk::testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::{vec, IntoVal};

const UNIT: i128 = 10_000_000; // 7 decimals
const T0: u64 = 1_800_000_000;
const DAY: u64 = 86_400;
const YEAR: u64 = 31_536_000;
const FEED_DEC: u32 = 14;
const FEED: i128 = 100_000_000_000_000; // 1.0 at 14 decimals
const MAX: i128 = i128::MAX;

/// A price feed the test can set to anything.
mod feed {
    use super::super::{Asset, PriceData};
    use soroban_sdk::{contract, contractimpl, Env};
    #[contract]
    pub struct TestFeed;
    #[contractimpl]
    impl TestFeed {
        pub fn __constructor(env: Env, decimals: u32) {
            env.storage().instance().set(&0u32, &decimals);
        }
        pub fn set(env: Env, asset: Asset, price: i128, timestamp: u64) {
            env.storage().instance().set(&asset, &PriceData { price, timestamp });
        }
        pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
            env.storage().instance().get(&asset)
        }
        pub fn decimals(env: Env) -> u32 {
            env.storage().instance().get(&0u32).unwrap()
        }
    }
}

/// A token that keeps 1% of every transfer.
mod fee_token {
    use soroban_sdk::{contract, contractimpl, Address, Env};
    #[contract]
    pub struct FeeToken;
    #[contractimpl]
    impl FeeToken {
        pub fn mint(env: Env, to: Address, amount: i128) {
            let b = Self::balance(env.clone(), to.clone());
            env.storage().instance().set(&to, &(b + amount));
        }
        pub fn balance(env: Env, id: Address) -> i128 {
            env.storage().instance().get(&id).unwrap_or(0)
        }
        pub fn decimals(_env: Env) -> u32 {
            7
        }
        pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
            from.require_auth();
            let f = Self::balance(env.clone(), from.clone());
            assert!(f >= amount);
            env.storage().instance().set(&from, &(f - amount));
            let t = Self::balance(env.clone(), to.clone());
            env.storage().instance().set(&to, &(t + amount - amount / 100));
        }
    }
}

struct T {
    env: Env,
    lend: LendClient<'static>,
    id: Address,
    base: Address,
    gold: Address,
    stock: Address,
    feed_a: Address,
    feed_b: Address,
    lender: Address,
    ana: Address,
    bot: Address,
}

fn params(asset: &Address, ltv: u32, liq: u32, bonus: u32, cap: i128, max_price: i128) -> MarketParams {
    MarketParams { asset: asset.clone(), ltv_bps: ltv, liq_bps: liq, bonus_bps: bonus, debt_cap: cap * UNIT, max_price: max_price * UNIT }
}

impl T {
    /// Gold at 80 (60% / 75%), stock at 25 (35% / 50%). The lender has supplied 10,000 tUSDC.
    fn new() -> T {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(T0);
        env.ledger().set_sequence_number(100);
        let admin = Address::generate(&env);
        let base = env.register_stellar_asset_contract_v2(admin.clone()).address();
        let gold = env.register_stellar_asset_contract_v2(admin.clone()).address();
        let stock = env.register_stellar_asset_contract_v2(admin.clone()).address();
        let feed_a = env.register(feed::TestFeed, (FEED_DEC,));
        let feed_b = env.register(feed::TestFeed, (FEED_DEC,));
        let markets = vec![&env, params(&gold, 6_000, 7_500, 500, 6_000, 400), params(&stock, 3_500, 5_000, 1_000, 2_000, 125)];
        let id = env.register(Lend, (base.clone(), feed_a.clone(), feed_b.clone(), markets));
        let (lender, ana, bot) = (Address::generate(&env), Address::generate(&env), Address::generate(&env));
        for who in [&lender, &ana, &bot] {
            StellarAssetClient::new(&env, &base).mint(who, &(100_000 * UNIT));
        }
        for a in [&gold, &stock] {
            StellarAssetClient::new(&env, a).mint(&ana, &(1_000 * UNIT));
        }
        let t = T { lend: LendClient::new(&env, &id), id, base, gold, stock, feed_a, feed_b, lender, ana, bot, env };
        t.prices(80 * FEED, 25 * FEED);
        t.lend.supply(&t.lender, &(10_000 * UNIT));
        t
    }

    fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }

    fn set_at(&self, feed_id: &Address, asset: &Address, price: i128, at: u64) {
        feed::TestFeedClient::new(&self.env, feed_id).set(&Asset::Stellar(asset.clone()), &price, &at);
    }

    /// Both feeds, both assets, now.
    fn prices(&self, gold: i128, stock: i128) {
        for f in [&self.feed_a, &self.feed_b] {
            self.set_at(f, &self.gold, gold, self.now());
            self.set_at(f, &self.stock, stock, self.now());
        }
    }

    /// Move the clock without touching the feeds.
    fn wait(&self, secs: u64) {
        self.env.ledger().set_timestamp(self.now() + secs);
    }

    fn bal(&self, token: &Address, who: &Address) -> i128 {
        TokenClient::new(&self.env, token).balance(who)
    }

    fn loan(&self, who: &Address, asset: &Address) -> LoanView {
        self.lend.account(who).loans.iter().find(|l| l.asset == *asset).unwrap()
    }

    /// The pool's books must equal its real balances, and nobody may be owed more than it has.
    fn check_books(&self, people: &[&Address]) {
        let p = self.lend.pool();
        assert_eq!(self.bal(&self.base, &self.id), p.cash, "cash differs from the real balance");
        assert_eq!(p.supplied, p.cash + p.borrowed);
        let mut claims = 0;
        let mut debts = 0;
        for who in people {
            let a = self.lend.account(who);
            claims += a.supplied;
            debts += a.borrowed;
        }
        assert!(claims <= p.supplied, "suppliers are owed {claims}, the pool has {}", p.supplied);
        assert!(debts >= p.borrowed, "debts {debts} below the pool's {}", p.borrowed);
        for m in p.markets.iter() {
            assert_eq!(self.bal(&m.params.asset, &self.id), m.collateral, "collateral differs from the real balance");
        }
    }
}

fn code<V: core::fmt::Debug, E: core::fmt::Debug>(r: Result<Result<V, E>, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>) -> Error {
    match r {
        Err(Ok(e)) => Error::try_from(e).unwrap_or_else(|_| panic!("not a lend error: {e:?}")),
        other => panic!("expected a refusal, got {other:?}"),
    }
}

// ----- supplying and withdrawing ----------------------------------------------------------------

#[test]
fn supply_then_withdraw_everything_returns_the_same_amount() {
    let t = T::new();
    let before = t.bal(&t.base, &t.ana);
    t.lend.supply(&t.ana, &(123 * UNIT + 7));
    assert_eq!(t.lend.account(&t.ana).supplied, 123 * UNIT + 7);
    assert_eq!(t.lend.withdraw(&t.ana, &MAX), 123 * UNIT + 7);
    assert_eq!(t.bal(&t.base, &t.ana), before);
    assert_eq!(t.lend.account(&t.ana).supplied, 0);
    t.check_books(&[&t.lender, &t.ana]);
}

#[test]
fn rounding_never_pays_out_more_than_came_in() {
    let t = T::new();
    t.lend.borrow(&t.ana, &t.gold, &(100 * UNIT), &(3_333 * UNIT + 1));
    t.wait(17 * DAY + 13);
    let start = t.bal(&t.base, &t.bot);
    // Awkward sizes at an awkward share price: every round trip in one ledger loses or breaks even.
    for amount in [1, 2, 3, 7, 999, 1_001, 12_345_677, UNIT, 777 * UNIT + 3] {
        if t.lend.try_supply(&t.bot, &amount).is_ok() {
            // One unit alone can round down to a claim of nothing.
            let got = t.lend.try_withdraw(&t.bot, &MAX).map(|v| v.unwrap()).unwrap_or(0);
            assert!(got <= amount, "put in {amount}, took out {got}");
            assert!(amount - got <= 2, "lost {} on {amount}", amount - got);
        }
        t.check_books(&[&t.lender, &t.ana, &t.bot]);
    }
    // Many small withdrawals cannot beat one large one either.
    t.lend.supply(&t.bot, &10_000);
    let mut out = 0;
    while let Ok(Ok(v)) = t.lend.try_withdraw(&t.bot, &7) {
        out += v;
    }
    out += t.lend.try_withdraw(&t.bot, &MAX).map(|v| v.unwrap()).unwrap_or(0);
    assert!(out <= 10_000);
    assert!(t.bal(&t.base, &t.bot) <= start);
    t.check_books(&[&t.lender, &t.ana, &t.bot]);
}

#[test]
fn sending_tokens_to_the_contract_does_not_move_the_share_price() {
    let t = T::new();
    let before = t.lend.account(&t.lender).supplied;
    TokenClient::new(&t.env, &t.base).transfer(&t.bot, &t.id, &(50_000 * UNIT));
    assert_eq!(t.lend.account(&t.lender).supplied, before);
    assert_eq!(t.lend.pool().cash, 10_000 * UNIT);
    // A small supplier after the gift still gets full value.
    t.lend.supply(&t.ana, &5);
    assert_eq!(t.lend.account(&t.ana).supplied, 5);
}

#[test]
fn supplier_withdrawing_more_than_their_own_is_refused() {
    let t = T::new();
    t.lend.supply(&t.ana, &(100 * UNIT));
    assert_eq!(code(t.lend.try_withdraw(&t.ana, &(100 * UNIT + 1))), Error::NotEnoughSupplied);
    assert_eq!(code(t.lend.try_withdraw(&t.bot, &1)), Error::NotEnoughSupplied);
    assert_eq!(code(t.lend.try_withdraw(&t.bot, &MAX)), Error::NotEnoughSupplied);
    assert_eq!(code(t.lend.try_withdraw(&t.ana, &0)), Error::BadAmount);
    assert_eq!(code(t.lend.try_withdraw(&t.ana, &-1)), Error::BadAmount);
    assert_eq!(code(t.lend.try_supply(&t.ana, &0)), Error::BadAmount);
    assert_eq!(code(t.lend.try_supply(&t.ana, &-5)), Error::BadAmount);
}

#[test]
fn supplier_withdrawing_more_than_the_pool_has_free_is_refused() {
    let t = T::new();
    t.lend.borrow(&t.ana, &t.gold, &(200 * UNIT), &(6_000 * UNIT - 5));
    assert_eq!(code(t.lend.try_withdraw(&t.lender, &(5_000 * UNIT))), Error::NotEnoughCash);
    assert_eq!(code(t.lend.try_withdraw(&t.lender, &MAX)), Error::NotEnoughCash);
    let free = t.lend.pool().cash;
    assert_eq!(t.lend.withdraw(&t.lender, &free), free);
    assert_eq!(t.lend.pool().cash, 0);
    // Once the loan is repaid the rest comes out.
    t.lend.repay(&t.ana, &t.gold, &(6_000 * UNIT), &MAX);
    t.lend.withdraw(&t.lender, &MAX);
    t.check_books(&[&t.lender, &t.ana]);
}

// ----- interest -----------------------------------------------------------------------------------

#[test]
fn rate_curve_points() {
    let env = Env::default();
    let bps = WAD / 10_000;
    assert_eq!(borrow_rate(&env, 100, 0), 100 * bps);
    assert_eq!(borrow_rate(&env, 0, 0), 100 * bps);
    assert_eq!(borrow_rate(&env, 60, 40), 350 * bps);
    assert_eq!(borrow_rate(&env, 20, 80), 600 * bps);
    assert_eq!(borrow_rate(&env, 10, 90), 2_800 * bps);
    assert_eq!(borrow_rate(&env, 0, 100), 5_000 * bps);
    // A year at 6% on the index.
    assert_eq!(grown_index(&env, WAD, 600 * bps, YEAR), WAD + 600 * bps);
    assert_eq!(grown_index(&env, WAD, 600 * bps, 0), WAD);
}

#[test]
fn interest_accrues_with_time_and_reaches_the_supplier() {
    let t = T::new();
    t.lend.borrow(&t.ana, &t.gold, &(200 * UNIT), &(4_000 * UNIT));
    // 40% lent out: 1% + 5% * 40/80 = 3.5% a year.
    assert_eq!(t.lend.pool().borrow_rate_bps, 350);
    assert_eq!(t.lend.pool().supply_rate_bps, 140);
    assert_eq!(t.loan(&t.ana, &t.gold).debt, 4_000 * UNIT);
    t.wait(YEAR / 2);
    assert_eq!(t.loan(&t.ana, &t.gold).debt, 4_070 * UNIT);
    t.wait(YEAR / 2);
    let debt = t.loan(&t.ana, &t.gold).debt;
    assert_eq!(debt, 4_140 * UNIT);
    let supplied = t.lend.account(&t.lender).supplied;
    assert!(supplied <= 10_140 * UNIT && supplied > 10_140 * UNIT - 100, "supplier has {supplied}");
    // Repay with a little extra: the extra comes back, the loan closes, and the supplier is paid in full.
    let before = t.bal(&t.base, &t.ana);
    assert_eq!(t.lend.repay(&t.ana, &t.gold, &(debt + UNIT), &MAX), debt);
    assert_eq!(before - t.bal(&t.base, &t.ana), debt);
    assert_eq!(t.bal(&t.gold, &t.ana), 1_000 * UNIT);
    let l = t.loan(&t.ana, &t.gold);
    assert_eq!((l.debt, l.collateral), (0, 0));
    assert_eq!(t.lend.pool().borrowed, 0);
    assert_eq!(t.lend.withdraw(&t.lender, &MAX), supplied);
    t.check_books(&[&t.lender, &t.ana]);
}

#[test]
fn no_time_or_no_debt_means_no_interest() {
    let t = T::new();
    t.wait(YEAR);
    assert_eq!(t.lend.account(&t.lender).supplied, 10_000 * UNIT);
    t.prices(80 * FEED, 25 * FEED);
    t.lend.borrow(&t.ana, &t.gold, &(100 * UNIT), &(1_000 * UNIT));
    assert_eq!(t.loan(&t.ana, &t.gold).debt, 1_000 * UNIT);
}

#[test]
fn tiny_repayments_never_shrink_the_debt_by_more_than_was_paid() {
    let t = T::new();
    t.lend.borrow(&t.ana, &t.gold, &(100 * UNIT), &(1_000 * UNIT + 3));
    t.wait(100 * DAY + 11);
    let mut debt = t.loan(&t.ana, &t.gold).debt;
    for _ in 0..25 {
        t.lend.repay(&t.ana, &t.gold, &1, &0);
        let now = t.loan(&t.ana, &t.gold).debt;
        assert!(debt - now <= 1, "paid 1, debt fell by {}", debt - now);
        debt = now;
    }
    t.check_books(&[&t.lender, &t.ana]);
}

// ----- borrowing limits -------------------------------------------------------------------------------

#[test]
fn over_borrowing_is_refused_at_the_exact_limit() {
    let t = T::new();
    // 10 gold at 80 = 800; 60% = 480.
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.gold, &(10 * UNIT), &(480 * UNIT + 1))), Error::OverLimit);
    t.lend.borrow(&t.ana, &t.gold, &(10 * UNIT), &(480 * UNIT));
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.gold, &0, &1)), Error::OverLimit);
    // Stock has the lowest limit: 10 at 25 = 250; 35% = 87.5.
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.stock, &(10 * UNIT), &(87 * UNIT + 5_000_001))), Error::OverLimit);
    t.lend.borrow(&t.ana, &t.stock, &(10 * UNIT), &(87 * UNIT + 5_000_000));
    // Without collateral nothing can be borrowed.
    assert_eq!(code(t.lend.try_borrow(&t.bot, &t.gold, &0, &1)), Error::OverLimit);
    t.check_books(&[&t.lender, &t.ana, &t.bot]);
}

#[test]
fn can_borrow_in_the_view_is_accepted_and_nearly_the_most() {
    let t = T::new();
    t.lend.borrow(&t.ana, &t.gold, &(50 * UNIT), &(500 * UNIT + 9));
    t.wait(200 * DAY + 77);
    t.prices(81 * FEED + 12_345, 25 * FEED);
    let l = t.loan(&t.ana, &t.gold);
    t.lend.borrow(&t.ana, &t.gold, &0, &l.can_borrow);
    let after = t.loan(&t.ana, &t.gold);
    assert!(after.debt <= after.borrow_limit && after.borrow_limit - after.debt <= 4);
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.gold, &0, &5)), Error::OverLimit);
}

#[test]
fn borrowing_more_than_the_pool_has_or_the_asset_ceiling_is_refused() {
    let t = T::new();
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.gold, &(900 * UNIT), &(10_000 * UNIT + 1))), Error::NotEnoughCash);
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.gold, &(900 * UNIT), &(6_000 * UNIT + 1))), Error::DebtCapReached);
    t.lend.borrow(&t.ana, &t.gold, &(900 * UNIT), &(6_000 * UNIT));
    assert_eq!(t.loan(&t.ana, &t.gold).can_borrow, 0);
    // The stock ceiling is counted on its own.
    t.lend.borrow(&t.ana, &t.stock, &(900 * UNIT), &(2_000 * UNIT));
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.stock, &0, &(10 * UNIT))), Error::DebtCapReached);
}

#[test]
fn the_lower_of_the_two_prices_counts() {
    let t = T::new();
    t.set_at(&t.feed_a, &t.gold, 80 * FEED + FEED / 2, t.now());
    // 10 gold at the lower price of 80: 480, not 483.
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.gold, &(10 * UNIT), &(481 * UNIT))), Error::OverLimit);
    assert_eq!(t.loan(&t.ana, &t.gold).price, 80 * UNIT);
    t.lend.borrow(&t.ana, &t.gold, &(10 * UNIT), &(480 * UNIT));
}

#[test]
fn bad_amounts_and_unlisted_assets_are_refused() {
    let t = T::new();
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.gold, &0, &0)), Error::BadAmount);
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.gold, &-1, &5)), Error::BadAmount);
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.gold, &5, &-1)), Error::BadAmount);
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.base, &UNIT, &1)), Error::AssetNotListed);
    assert_eq!(code(t.lend.try_repay(&t.ana, &t.gold, &0, &0)), Error::BadAmount);
    assert_eq!(code(t.lend.try_repay(&t.ana, &t.gold, &-1, &0)), Error::BadAmount);
    assert_eq!(code(t.lend.try_repay(&t.ana, &t.gold, &UNIT, &0)), Error::NothingOwed);
    assert_eq!(code(t.lend.try_repay(&t.ana, &t.gold, &0, &MAX)), Error::NotEnoughCollateral);
    assert_eq!(code(t.lend.try_liquidate(&t.bot, &t.ana, &t.gold, &UNIT)), Error::NothingOwed);
}

// ----- collateral ------------------------------------------------------------------------------------

#[test]
fn withdrawing_collateral_that_backs_a_loan_is_refused() {
    let t = T::new();
    t.lend.borrow(&t.ana, &t.gold, &(20 * UNIT), &(480 * UNIT));
    // 480 needs exactly 10 gold at 80 and 60%, so 10 of the 20 can go and not a unit more.
    assert_eq!(code(t.lend.try_repay(&t.ana, &t.gold, &0, &(10 * UNIT + 1))), Error::OverLimit);
    assert_eq!(code(t.lend.try_repay(&t.ana, &t.gold, &0, &MAX)), Error::OverLimit);
    t.lend.repay(&t.ana, &t.gold, &0, &(10 * UNIT));
    assert_eq!(code(t.lend.try_repay(&t.ana, &t.gold, &0, &1)), Error::OverLimit);
    assert_eq!(code(t.lend.try_repay(&t.ana, &t.gold, &0, &(11 * UNIT))), Error::NotEnoughCollateral);
    // Repaying half frees half, in one step.
    t.lend.repay(&t.ana, &t.gold, &(240 * UNIT), &(5 * UNIT));
    assert_eq!(code(t.lend.try_repay(&t.ana, &t.gold, &0, &1)), Error::OverLimit);
    // Collateral of another person or another asset is out of reach.
    assert_eq!(code(t.lend.try_repay(&t.bot, &t.gold, &0, &1)), Error::NotEnoughCollateral);
    assert_eq!(code(t.lend.try_repay(&t.ana, &t.stock, &0, &1)), Error::NotEnoughCollateral);
    t.check_books(&[&t.lender, &t.ana]);
}

#[test]
fn each_loan_stands_on_its_own_collateral() {
    let t = T::new();
    t.lend.borrow(&t.ana, &t.gold, &(100 * UNIT), &(1_000 * UNIT));
    t.lend.borrow(&t.ana, &t.stock, &(100 * UNIT), &(800 * UNIT));
    // The stock gaps down 40%: its loan is unhealthy, the gold loan is untouched.
    t.prices(80 * FEED, 15 * FEED);
    assert_eq!(code(t.lend.try_liquidate(&t.bot, &t.ana, &t.gold, &UNIT)), Error::Healthy);
    let (paid, seized) = t.lend.liquidate(&t.bot, &t.ana, &t.stock, &(400 * UNIT));
    assert_eq!(paid, 400 * UNIT);
    assert_eq!(seized, 400 * UNIT * 110 / 100 / 15);
    let a = t.lend.account(&t.ana);
    assert_eq!(a.borrowed, 1_400 * UNIT);
    assert_eq!(a.collateral_value, 8_000 * UNIT + a.loans.get(1).unwrap().value);
    assert_eq!(a.lowest_health_bps, a.loans.get(1).unwrap().health_bps);
    t.check_books(&[&t.lender, &t.ana, &t.bot]);
}

// ----- price feeds ----------------------------------------------------------------------------------------

/// While gold has no usable price for `why`, everything that needs a price is refused, and
/// everything that does not still works.
fn assert_blocked(t: &T, why: Error) {
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.gold, &0, &1)), why);
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.gold, &UNIT, &1)), why);
    assert_eq!(code(t.lend.try_repay(&t.ana, &t.gold, &0, &1)), why);
    assert_eq!(code(t.lend.try_liquidate(&t.bot, &t.ana, &t.gold, &UNIT)), why);
    let l = t.loan(&t.ana, &t.gold);
    assert_eq!((l.price_reason, l.price, l.can_borrow), (why as u32, 0, 0));
    assert!(l.liq_price > 0, "the liquidation price does not depend on the feeds");
    t.lend.supply(&t.bot, &UNIT);
    t.lend.withdraw(&t.bot, &(UNIT / 2));
    t.lend.borrow(&t.ana, &t.gold, &UNIT, &0);
    t.lend.repay(&t.ana, &t.gold, &UNIT, &0);
    t.check_books(&[&t.lender, &t.ana, &t.bot]);
}

fn with_gold_loan() -> T {
    let t = T::new();
    t.lend.borrow(&t.ana, &t.gold, &(100 * UNIT), &(1_000 * UNIT));
    t
}

#[test]
fn stale_feed_is_refused() {
    let t = with_gold_loan();
    t.wait(600);
    t.lend.borrow(&t.ana, &t.gold, &0, &1); // exactly 10 minutes old still counts
    t.wait(1);
    assert_blocked(&t, Error::FeedStale);
    // One fresh feed is not enough.
    t.set_at(&t.feed_a, &t.gold, 80 * FEED, t.now());
    assert_blocked(&t, Error::FeedStale);
    t.set_at(&t.feed_b, &t.gold, 80 * FEED, t.now());
    t.lend.borrow(&t.ana, &t.gold, &0, &1);
}

#[test]
fn closing_a_loan_works_while_the_feeds_are_down() {
    let t = with_gold_loan();
    t.wait(DAY);
    let debt = t.loan(&t.ana, &t.gold).debt;
    assert_eq!(t.lend.repay(&t.ana, &t.gold, &(debt + 10), &MAX), debt);
    assert_eq!(t.bal(&t.gold, &t.ana), 1_000 * UNIT);
}

#[test]
fn disagreeing_feeds_are_refused() {
    let t = with_gold_loan();
    t.set_at(&t.feed_a, &t.gold, 80 * FEED * 101 / 100, t.now()); // exactly 1% apart is accepted
    t.lend.borrow(&t.ana, &t.gold, &0, &1);
    t.set_at(&t.feed_a, &t.gold, 80 * FEED * 101 / 100 + 1, t.now());
    assert_blocked(&t, Error::FeedsDisagree);
    t.set_at(&t.feed_a, &t.gold, 40 * FEED, t.now());
    assert_blocked(&t, Error::FeedsDisagree);
}

#[test]
fn price_100x_on_one_feed_is_refused() {
    let t = with_gold_loan();
    t.set_at(&t.feed_a, &t.gold, 8_000 * FEED, t.now());
    assert_blocked(&t, Error::FeedsDisagree);
    t.set_at(&t.feed_a, &t.gold, 80 * FEED / 100, t.now());
    assert_blocked(&t, Error::FeedsDisagree);
}

#[test]
fn price_100x_up_on_both_feeds_cannot_be_borrowed_against() {
    let t = with_gold_loan();
    t.prices(8_000 * FEED, 2_500 * FEED);
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.gold, &0, &1)), Error::PriceAboveCap);
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.stock, &(100 * UNIT), &UNIT)), Error::PriceAboveCap);
    assert_eq!(code(t.lend.try_repay(&t.ana, &t.gold, &0, &1)), Error::PriceAboveCap);
    assert_eq!(code(t.lend.try_liquidate(&t.bot, &t.ana, &t.gold, &UNIT)), Error::Healthy);
    let l = t.loan(&t.ana, &t.gold);
    assert_eq!((l.price_reason, l.can_borrow), (Error::PriceAboveCap as u32, 0));
    // Five times up is the most the pool ever lends against (max_price), and the ceiling still holds.
    t.prices(400 * FEED, 125 * FEED);
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.stock, &(900 * UNIT), &(2_001 * UNIT))), Error::DebtCapReached);
    t.check_books(&[&t.lender, &t.ana]);
}

#[test]
fn price_100x_down_on_both_feeds_liquidates_and_writes_off_the_rest() {
    let t = with_gold_loan();
    t.prices(80 * FEED / 100, 25 * FEED);
    assert_eq!(code(t.lend.try_borrow(&t.ana, &t.gold, &0, &1)), Error::OverLimit);
    // 100 gold are now worth 80, so the liquidator pays 80 / 1.05 and takes all of it.
    let bot = t.bal(&t.base, &t.bot);
    let (paid, seized) = t.lend.liquidate(&t.bot, &t.ana, &t.gold, &(1_000 * UNIT));
    assert_eq!(paid, (80 * UNIT * 100 + 104) / 105);
    assert_eq!(seized, 100 * UNIT);
    assert_eq!(bot - t.bal(&t.base, &t.bot), paid, "the unused part comes back");
    let l = t.loan(&t.ana, &t.gold);
    assert_eq!((l.collateral, l.debt), (0, 0));
    // The supplier bears the loss at once; what the pool says it holds is really there.
    let p = t.lend.pool();
    assert_eq!((p.borrowed, p.cash), (0, 9_000 * UNIT + paid));
    let left = t.lend.account(&t.lender).supplied;
    assert!(left <= 9_000 * UNIT + paid && left > 9_000 * UNIT + paid - 100);
    t.lend.withdraw(&t.lender, &MAX);
    t.check_books(&[&t.lender, &t.ana, &t.bot]);
    // The pool still works afterwards.
    t.prices(80 * FEED, 25 * FEED);
    t.lend.supply(&t.lender, &(100 * UNIT));
    t.lend.borrow(&t.ana, &t.gold, &(10 * UNIT), &(50 * UNIT));
    t.check_books(&[&t.lender, &t.ana, &t.bot]);
}

#[test]
fn missing_zero_negative_future_and_absurd_prices_are_refused() {
    let t = with_gold_loan();
    for p in [0, -1, -80 * FEED, i128::MIN, i128::MAX] {
        t.set_at(&t.feed_b, &t.gold, p, t.now());
        assert_blocked(&t, Error::BadPrice);
    }
    t.set_at(&t.feed_b, &t.gold, 80 * FEED, t.now() + 1);
    assert_blocked(&t, Error::BadPrice);

    // An asset neither feed knows.
    let env = &t.env;
    let other = env.register_stellar_asset_contract_v2(Address::generate(env)).address();
    StellarAssetClient::new(env, &other).mint(&t.ana, &(10 * UNIT));
    let id = env.register(Lend, (t.base.clone(), t.feed_a.clone(), t.feed_b.clone(), vec![env, params(&other, 5_000, 6_000, 500, 100, 100)]));
    let c = LendClient::new(env, &id);
    c.supply(&t.lender, &(10 * UNIT));
    assert_eq!(code(c.try_borrow(&t.ana, &other, &(10 * UNIT), &1)), Error::FeedMissing);
}

// ----- liquidation -------------------------------------------------------------------------------------------

#[test]
fn a_healthy_loan_cannot_be_liquidated() {
    let t = T::new();
    t.lend.borrow(&t.ana, &t.gold, &(100 * UNIT), &(4_800 * UNIT));
    assert_eq!(code(t.lend.try_liquidate(&t.bot, &t.ana, &t.gold, &UNIT)), Error::Healthy);
    // 4,800 / (100 * 75%) = 64: at 64 it is exactly on the limit, a hair below it is not.
    assert_eq!(t.loan(&t.ana, &t.gold).liq_price, 64 * UNIT);
    t.prices(64 * FEED, 25 * FEED);
    assert_eq!(t.loan(&t.ana, &t.gold).health_bps, 10_000);
    assert_eq!(code(t.lend.try_liquidate(&t.bot, &t.ana, &t.gold, &UNIT)), Error::Healthy);
    t.prices(64 * FEED - 10_000_000, 25 * FEED);
    t.lend.liquidate(&t.bot, &t.ana, &t.gold, &UNIT);
}

#[test]
fn an_unhealthy_loan_is_liquidated_by_half_and_becomes_healthy() {
    let t = T::new();
    t.lend.borrow(&t.ana, &t.gold, &(100 * UNIT), &(4_800 * UNIT));
    t.prices(60 * FEED, 25 * FEED);
    let (base0, gold0) = (t.bal(&t.base, &t.bot), t.bal(&t.gold, &t.bot));
    // Asks to repay everything; half is taken and the rest returned.
    let (paid, seized) = t.lend.liquidate(&t.bot, &t.ana, &t.gold, &(4_800 * UNIT));
    assert_eq!(paid, 2_400 * UNIT);
    assert_eq!(seized, 42 * UNIT); // 2,400 * 1.05 / 60
    assert_eq!(base0 - t.bal(&t.base, &t.bot), paid);
    assert_eq!(t.bal(&t.gold, &t.bot) - gold0, seized);
    let l = t.loan(&t.ana, &t.gold);
    assert_eq!((l.collateral, l.debt), (58 * UNIT, 2_400 * UNIT));
    assert!(l.health_bps > 10_000);
    assert_eq!(code(t.lend.try_liquidate(&t.bot, &t.ana, &t.gold, &UNIT)), Error::Healthy);
    // No supplier lost anything.
    assert!(t.lend.account(&t.lender).supplied >= 10_000 * UNIT - 1);
    t.check_books(&[&t.lender, &t.ana, &t.bot]);
}

#[test]
fn interest_alone_can_make_a_loan_unhealthy() {
    let t = T::new();
    t.lend.borrow(&t.ana, &t.stock, &(100 * UNIT), &(875 * UNIT));
    let l = t.loan(&t.ana, &t.stock);
    assert!(l.health_bps > 14_000);
    // About 1.5% a year at this size, so it takes decades; the clock is all that changes.
    t.wait(40 * YEAR);
    t.prices(80 * FEED, 25 * FEED);
    assert!(t.loan(&t.ana, &t.stock).health_bps < 10_000);
    t.lend.liquidate(&t.bot, &t.ana, &t.stock, &(100 * UNIT));
    t.check_books(&[&t.lender, &t.ana, &t.bot]);
}

#[test]
fn a_small_loan_can_be_cleared_in_one_go() {
    let t = T::new();
    t.lend.borrow(&t.ana, &t.gold, &(2 * UNIT), &(96 * UNIT));
    t.prices(60 * FEED, 25 * FEED);
    let (paid, seized) = t.lend.liquidate(&t.bot, &t.ana, &t.gold, &(200 * UNIT));
    assert_eq!(paid, 96 * UNIT);
    assert_eq!(seized, 96 * UNIT * 105 / 100 / 60);
    let l = t.loan(&t.ana, &t.gold);
    assert_eq!((l.debt, l.collateral), (0, 2 * UNIT - seized));
    // What is left belongs to the borrower.
    t.lend.repay(&t.ana, &t.gold, &0, &MAX);
    t.check_books(&[&t.lender, &t.ana, &t.bot]);
}

#[test]
fn partial_liquidation_under_water_keeps_the_books_straight() {
    let t = T::new();
    t.lend.borrow(&t.ana, &t.stock, &(100 * UNIT), &(875 * UNIT));
    t.prices(80 * FEED, 5 * FEED); // 500 of collateral behind 875
    let mut seized_all = 0;
    for _ in 0..3 {
        let (paid, seized) = t.lend.liquidate(&t.bot, &t.ana, &t.stock, &(100 * UNIT));
        assert_eq!(paid, 100 * UNIT);
        seized_all += seized;
        assert!(t.loan(&t.ana, &t.stock).debt > 0, "nothing is written off while collateral remains");
    }
    let (_, seized) = t.lend.liquidate(&t.bot, &t.ana, &t.stock, &(1_000 * UNIT));
    seized_all += seized;
    assert_eq!(seized_all, 100 * UNIT);
    assert_eq!(t.loan(&t.ana, &t.stock).debt, 0);
    t.lend.withdraw(&t.lender, &MAX);
    t.check_books(&[&t.lender, &t.ana, &t.bot]);
}

// ----- signatures, receipts and setup ------------------------------------------------------------------------------

#[test]
fn only_the_owner_can_move_their_position() {
    let t = with_gold_loan();
    let env = &t.env;
    let run = |f: &str, args: Vec<soroban_sdk::Val>| {
        env.try_invoke_contract::<soroban_sdk::Val, soroban_sdk::Error>(&t.id, &Symbol::new(env, f), args).is_ok()
    };
    // The bot signs calls that name someone else: none of them pass.
    let calls: [(&'static str, Vec<soroban_sdk::Val>); 4] = [
        ("withdraw", (t.lender.clone(), UNIT).into_val(env)),
        ("supply", (t.lender.clone(), UNIT).into_val(env)),
        ("borrow", (t.ana.clone(), t.gold.clone(), 0i128, UNIT).into_val(env)),
        ("repay", (t.ana.clone(), t.gold.clone(), 0i128, UNIT).into_val(env)),
    ];
    for (f, args) in calls.iter() {
        env.set_auths(&[]);
        env.mock_auths(&[MockAuth { address: &t.bot, invoke: &MockAuthInvoke { contract: &t.id, fn_name: f, args: args.clone(), sub_invokes: &[] } }]);
        assert!(!run(f, args.clone()), "{f} passed without the owner's signature");
    }
    env.mock_all_auths();
    assert_eq!(t.lend.account(&t.lender).supplied, 10_000 * UNIT);
    // The very same calls pass once the owner signs, so the missing signature is what stopped them.
    for (f, args) in calls.iter() {
        assert!(run(f, args.clone()), "{f} failed with the owner's signature");
    }
}

#[test]
fn a_token_that_delivers_less_undoes_the_call() {
    let t = T::new();
    let env = &t.env;
    let fee = env.register(fee_token::FeeToken, ());
    fee_token::FeeTokenClient::new(env, &fee).mint(&t.ana, &(1_000 * UNIT));
    // As collateral...
    for f in [&t.feed_a, &t.feed_b] {
        t.set_at(f, &fee, 80 * FEED, t.now());
    }
    let id = env.register(Lend, (t.base.clone(), t.feed_a.clone(), t.feed_b.clone(), vec![env, params(&fee, 5_000, 6_000, 500, 1_000, 400)]));
    let c = LendClient::new(env, &id);
    c.supply(&t.lender, &(100 * UNIT));
    assert_eq!(code(c.try_borrow(&t.ana, &fee, &(10 * UNIT), &UNIT)), Error::WrongReceipt);
    assert_eq!(c.account(&t.ana).loans.get(0).unwrap().collateral, 0);
    assert_eq!(fee_token::FeeTokenClient::new(env, &fee).balance(&t.ana), 1_000 * UNIT);
    // ...and as the lent token.
    let id = env.register(Lend, (fee.clone(), t.feed_a.clone(), t.feed_b.clone(), vec![env, params(&t.gold, 5_000, 6_000, 500, 1_000, 400)]));
    let c = LendClient::new(env, &id);
    assert_eq!(code(c.try_supply(&t.ana, &(100 * UNIT))), Error::WrongReceipt);
    assert_eq!(c.pool().supplied, 0);
}

#[test]
fn bad_setups_are_refused() {
    let t = T::new();
    let env = &t.env;
    let ok = params(&t.gold, 6_000, 7_500, 500, 100, 400);
    let try_new = |base: &Address, a: &Address, b: &Address, m: Vec<MarketParams>| {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| env.register(Lend, (base.clone(), a.clone(), b.clone(), m)))).is_ok()
    };
    assert!(try_new(&t.base, &t.feed_a, &t.feed_b, vec![env, ok.clone()]));
    assert!(!try_new(&t.base, &t.feed_a, &t.feed_a, vec![env, ok.clone()]), "one feed used twice");
    assert!(!try_new(&t.base, &t.feed_a, &t.feed_b, vec![env]), "no assets");
    assert!(!try_new(&t.gold, &t.feed_a, &t.feed_b, vec![env, ok.clone()]), "lent token as collateral");
    assert!(!try_new(&t.base, &t.feed_a, &t.feed_b, vec![env, ok.clone(), ok.clone()]), "asset listed twice");
    assert!(!try_new(&t.base, &t.feed_a, &t.feed_b, vec![env, MarketParams { ltv_bps: 7_500, ..ok.clone() }]), "no room before liquidation");
    assert!(!try_new(&t.base, &t.feed_a, &t.feed_b, vec![env, MarketParams { ltv_bps: 0, ..ok.clone() }]));
    assert!(!try_new(&t.base, &t.feed_a, &t.feed_b, vec![env, MarketParams { liq_bps: 9_600, ..ok.clone() }]), "bonus not covered");
    assert!(!try_new(&t.base, &t.feed_a, &t.feed_b, vec![env, MarketParams { debt_cap: 0, ..ok.clone() }]));
    assert!(!try_new(&t.base, &t.feed_a, &t.feed_b, vec![env, MarketParams { max_price: 0, ..ok }]));
}

// ----- many random steps ------------------------------------------------------------------------------------------

/// Random supply, withdraw, borrow, repay, unlock, liquidate, price and time steps by three people.
/// After each, the books equal the real balances and nobody is owed more than the pool has.
#[test]
fn random_steps_keep_the_pool_solvent() {
    let (mut all_liquidated, mut all_written_off) = (0, 0);
    for seed0 in [7u64, 4_242, 99_991] {
        let t = T::new();
        t.env.cost_estimate().budget().reset_unlimited();
        for who in [&t.lender, &t.bot] {
            for a in [&t.gold, &t.stock] {
                StellarAssetClient::new(&t.env, a).mint(who, &(1_000 * UNIT));
            }
        }
        let people = [&t.lender, &t.ana, &t.bot];
        let assets = [&t.gold, &t.stock];
        let mut seed = seed0;
        let mut r = |n: u64| {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
            (seed >> 33) % n
        };
        let (mut gold, mut stock) = (80 * FEED, 25 * FEED);
        let (mut passed, mut liquidated, mut written_off) = (0, 0, 0);
        for _ in 0..100 {
            let who = people[r(3) as usize];
            let asset = assets[r(2) as usize];
            let amount = (r(3_000) as i128) * UNIT / (1 + r(50) as i128) + r(9) as i128;
            let small = amount / 60;
            let ok = match r(12) {
                0 => t.lend.try_supply(who, &amount).is_ok(),
                1 => t.lend.try_withdraw(who, &if r(8) == 0 { MAX } else { amount }).is_ok(),
                2..=4 => {
                    // Lock some, then borrow close to the most the loan allows, so a price fall can make it unhealthy.
                    let _ = t.lend.try_borrow(who, asset, &(small + 1), &0);
                    let room = t.loan(who, asset).can_borrow;
                    t.lend.try_borrow(who, asset, &0, &(room * (60 + r(41) as i128) / 100)).is_ok()
                }
                5 => t.lend.try_repay(who, asset, &amount, &0).is_ok(),
                6 => t.lend.try_repay(who, asset, &0, &if r(3) == 0 { MAX } else { small }).is_ok(),
                7 | 8 => {
                    // Try every loan; only the unhealthy ones may go through.
                    let mut any = false;
                    for (owner, a) in people.iter().flat_map(|p| assets.iter().map(move |a| (*p, *a))) {
                        let before = t.loan(owner, a);
                        let done = t.lend.try_liquidate(who, owner, a, &(amount + UNIT)).is_ok();
                        assert_eq!(done, before.debt > 0 && before.debt > before.liq_limit, "liquidated a healthy loan, or refused an unhealthy one");
                        let after = t.loan(owner, a);
                        written_off += (done && after.collateral == 0) as u32;
                        liquidated += done as u32;
                        any |= done;
                    }
                    any
                }
                9 => {
                    t.wait(r(30 * DAY));
                    true
                }
                _ => {
                    // Falls of up to 60%, rises of up to 40%.
                    gold = (gold * (40 + r(101) as i128) / 100).clamp(20 * FEED, 390 * FEED);
                    stock = (stock * (40 + r(101) as i128) / 100).clamp(4 * FEED, 120 * FEED);
                    true
                }
            };
            passed += ok as u32;
            t.prices(gold, stock);
            t.check_books(&people);
        }
        assert!(passed > 35, "only {passed} steps did anything");
        std::println!("seed {seed0}: {passed} of 100 steps passed, {liquidated} liquidations, {written_off} closed with nothing left");
        all_liquidated += liquidated;
        all_written_off += written_off;
    }
    assert!(all_liquidated > 5 && all_written_off > 0, "the run never exercised liquidation");
}

#[path = "attack.rs"]
mod attack;
