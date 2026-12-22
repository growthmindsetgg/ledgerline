//! Lending pool for Ledgerline's Invest screen. Build spec and risks: docs/LEND-SPEC.md.
//!
//! People supply tUSDC and earn interest. Borrowers lock a listed asset and borrow tUSDC
//! against it. Everything is public and runs on testnet with test assets.
//!
//! - No admin and no upgrade function. The tUSDC token, both price feeds, the listed assets and
//!   every limit are fixed in the constructor.
//! - **One loan per person per asset.** Each loan stands on its own collateral, so a price gap in
//!   one asset cannot get a loan against another asset liquidated, and each loan has one exact
//!   liquidation price.
//! - A price is used only when both feeds are fresh and agree, and then the LOWER one is used.
//!   Supplying, withdrawing supply, adding collateral and repaying never need a price.
//! - The value of a supplier's share comes from amounts this contract recorded itself, never from
//!   its token balance, so sending tokens to the contract cannot move it.
//! - Every rounding goes against the caller and in favour of the pool.
//! - State is saved before any token moves, and what arrives is measured: a token that delivers
//!   anything but the exact amount undoes the call.
#![no_std]

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token, Address, Env, Symbol, Vec, I256,
};

// ----- limits fixed in code (docs/LEND-SPEC.md, "Limits") --------------------------------

/// The two feeds may differ by at most 1% of the lower price.
pub const MAX_FEED_SPREAD_BPS: i128 = 100;
/// A price older than 10 minutes is stale.
pub const MAX_PRICE_AGE_SECS: u64 = 600;
/// Yearly borrow rate when nothing is borrowed: 1%.
pub const BASE_RATE_BPS: i128 = 100;
/// Share of the pool lent out at which the rate starts climbing steeply: 80%.
pub const KINK_UTIL_BPS: i128 = 8_000;
/// Yearly borrow rate at the kink: 6%.
pub const KINK_RATE_BPS: i128 = 600;
/// Yearly borrow rate when everything is lent out: 50%.
pub const FULL_RATE_BPS: i128 = 5_000;
/// One liquidation may repay at most half of a loan that its collateral still covers.
pub const CLOSE_FACTOR_BPS: i128 = 5_000;
/// Loans of up to 100 whole tUSDC may be liquidated in one go.
pub const SMALL_LOAN: i128 = 100;
pub const MAX_MARKETS: u32 = 10;

const YEAR_SECS: i128 = 31_536_000;
const BPS: i128 = 10_000;
/// Scale of the debt index and of prices inside the contract.
const WAD: i128 = 1_000_000_000_000_000_000;
const PRICE_DECIMALS: u32 = 18;
/// Unowned shares and assets that keep the first supplier from skewing the share price.
const VIRTUAL_SHARES: i128 = 1_000;
const VIRTUAL_ASSETS: i128 = 1;

const TTL_THRESHOLD: u32 = 518_400; // ~30 days
const TTL_EXTEND_TO: u32 = 3_110_400; // ~180 days, the testnet maximum
/// The code entry is large and its rent is paid by whoever calls. Extending it by months at once would
/// cost a caller more than a transaction's fee field can hold, which would block every call. So calls
/// only ever top it up by a day; the setup script pays for the long extension.
const CODE_TTL_THRESHOLD: u32 = 120_960; // ~7 days
const CODE_TTL_EXTEND_TO: u32 = 138_240; // ~8 days

/// Codes start at 801 so they cannot be confused with a token's or the venue's own errors.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    BadConfig = 801,
    AssetNotListed = 802,
    BadAmount = 803,
    /// A feed has no price for the asset, or could not be read.
    FeedMissing = 804,
    /// A feed's price is older than 10 minutes.
    FeedStale = 805,
    /// The two feeds differ by more than 1%.
    FeedsDisagree = 806,
    /// A feed returned a zero, negative, absurd or future-dated price.
    BadPrice = 807,
    /// The price is above the highest one this pool lends against for the asset.
    PriceAboveCap = 808,
    /// The loan would exceed the asset's loan-to-value limit.
    OverLimit = 809,
    /// The pool does not have that much tUSDC free right now.
    NotEnoughCash = 810,
    /// The supplier does not have that much in the pool.
    NotEnoughSupplied = 811,
    /// The loan does not hold that much collateral.
    NotEnoughCollateral = 812,
    /// Everyone's loans against this asset have reached its ceiling.
    DebtCapReached = 813,
    NothingOwed = 814,
    /// The loan is within its limit, so it cannot be liquidated.
    Healthy = 815,
    /// The token did not deliver exactly what was sent.
    WrongReceipt = 816,
    Overflow = 817,
}

// ----- SEP-40 price feed interface (the subset this contract reads) ------------------------

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contractclient(name = "PriceFeedClient")]
pub trait PriceFeed {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
    fn decimals(env: Env) -> u32;
}

// ----- data -------------------------------------------------------------------------------

/// The fixed terms for one collateral asset.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MarketParams {
    pub asset: Address,
    /// Most that can be borrowed, as a share of the collateral's value.
    pub ltv_bps: u32,
    /// The loan can be liquidated once the debt is above this share of the collateral's value.
    pub liq_bps: u32,
    /// Extra collateral a liquidator receives.
    pub bonus_bps: u32,
    /// Most tUSDC everyone together may borrow against this asset.
    pub debt_cap: i128,
    /// No new borrowing or unlocking above this price (tUSDC units per whole asset).
    pub max_price: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Market {
    pub params: MarketParams,
    pub decimals: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub base: Address,
    pub base_decimals: u32,
    pub feed_a: Address,
    pub feed_a_decimals: u32,
    pub feed_b: Address,
    pub feed_b_decimals: u32,
    pub markets: Vec<Market>,
}

/// The pool's own books. `cash` is what this contract recorded, not its token balance.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Pool {
    pub cash: i128,
    pub supply_shares: i128,
    /// Everyone's debt divided by `index`.
    pub scaled_debt: i128,
    /// Grows with interest; starts at 1e18.
    pub index: i128,
    pub accrued_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Loan {
    pub collateral: i128,
    pub scaled_debt: i128,
}

#[contracttype]
enum DataKey {
    Config,
    Pool,
    /// Sum of all loans against an asset.
    Totals(Address),
    Shares(Address),
    Loan(Address, Address),
}

// ----- views --------------------------------------------------------------------------------

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MarketView {
    pub params: MarketParams,
    pub collateral: i128,
    pub borrowed: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolView {
    /// tUSDC suppliers own, interest included.
    pub supplied: i128,
    pub borrowed: i128,
    /// tUSDC free to borrow or withdraw now.
    pub cash: i128,
    pub utilisation_bps: u32,
    pub borrow_rate_bps: u32,
    pub supply_rate_bps: u32,
    pub markets: Vec<MarketView>,
}

/// One loan, with interest up to now. Money fields are tUSDC units.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LoanView {
    pub asset: Address,
    pub collateral: i128,
    pub debt: i128,
    /// 0 when the price can be used, else the `Error` code that blocks borrowing and unlocking.
    pub price_reason: u32,
    /// The lower feed price, tUSDC units per whole asset; 0 when unusable.
    pub price: i128,
    pub value: i128,
    pub borrow_limit: i128,
    pub liq_limit: i128,
    /// Most that can be borrowed on top right now (loan limit, free cash and the asset's ceiling).
    pub can_borrow: i128,
    /// `liq_limit / debt` in basis points: at or above 10000 the loan is safe. 0 without a debt or a price.
    pub health_bps: i128,
    /// The loan can be liquidated below this price; 0 without a debt.
    pub liq_price: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountView {
    pub supplied: i128,
    /// Sums over all loans. `collateral_value` leaves out assets whose price is unusable.
    pub collateral_value: i128,
    pub borrowed: i128,
    /// The lowest health of any loan (each is liquidated on its own); 0 without a priced debt.
    pub lowest_health_bps: i128,
    /// One entry per listed asset, in the order they were listed.
    pub loans: Vec<LoanView>,
}

// ----- events -------------------------------------------------------------------------------

#[contractevent(topics = ["lend_supplied"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Supplied {
    #[topic]
    pub owner: Address,
    pub amount: i128,
    pub shares: i128,
}

#[contractevent(topics = ["lend_withdrawn"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Withdrawn {
    #[topic]
    pub owner: Address,
    pub amount: i128,
    pub shares: i128,
}

#[contractevent(topics = ["lend_borrowed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Borrowed {
    #[topic]
    pub owner: Address,
    #[topic]
    pub asset: Address,
    pub locked: i128,
    pub amount: i128,
}

#[contractevent(topics = ["lend_repaid"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Repaid {
    #[topic]
    pub owner: Address,
    #[topic]
    pub asset: Address,
    pub amount: i128,
    pub unlocked: i128,
}

#[contractevent(topics = ["lend_liquidated"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Liquidated {
    #[topic]
    pub owner: Address,
    #[topic]
    pub asset: Address,
    pub liquidator: Address,
    pub paid: i128,
    pub seized: i128,
    /// Debt no collateral was left for: suppliers bear it.
    pub written_off: i128,
}

// ----- pure helpers (unit-tested directly) -----------------------------------------------------

fn big(env: &Env, n: i128) -> I256 {
    I256::from_i128(env, n)
}

fn pow10(env: &Env, n: u32) -> I256 {
    I256::from_i32(env, 10).pow(n)
}

fn small(env: &Env, n: &I256) -> i128 {
    n.to_i128().unwrap_or_else(|| panic_with_error!(env, Error::Overflow))
}

/// a * b / d, rounded down. All inputs are non-negative and d is positive.
fn mul_div(env: &Env, a: i128, b: i128, d: i128) -> i128 {
    small(env, &big(env, a).mul(&big(env, b)).div(&big(env, d)))
}

/// a * b / d, rounded up.
fn mul_div_up(env: &Env, a: i128, b: i128, d: i128) -> i128 {
    small(env, &big(env, a).mul(&big(env, b)).add(&big(env, d - 1)).div(&big(env, d)))
}

/// Share of the pool that is lent out, at 1e18.
pub fn utilisation(env: &Env, cash: i128, debt: i128) -> i128 {
    if debt <= 0 {
        return 0;
    }
    mul_div(env, debt, WAD, cash + debt)
}

/// Yearly borrow rate at 1e18: 1% when idle, 6% at 80% lent out, 50% when all is lent out.
pub fn borrow_rate(env: &Env, cash: i128, debt: i128) -> i128 {
    let unit = WAD / BPS;
    let util = utilisation(env, cash, debt);
    let kink = KINK_UTIL_BPS * unit;
    if util <= kink {
        BASE_RATE_BPS * unit + mul_div(env, (KINK_RATE_BPS - BASE_RATE_BPS) * unit, util, kink)
    } else {
        KINK_RATE_BPS * unit + mul_div(env, (FULL_RATE_BPS - KINK_RATE_BPS) * unit, util - kink, WAD - kink)
    }
}

/// The debt index after `secs` more seconds at `rate`.
pub fn grown_index(env: &Env, index: i128, rate: i128, secs: u64) -> i128 {
    let grow = big(env, index).mul(&big(env, rate)).mul(&big(env, secs as i128));
    index + small(env, &grow.div(&big(env, WAD).mul(&big(env, YEAR_SECS))))
}

/// What `amount` of an asset is worth in tUSDC units at an 18-decimal price, rounded down.
pub fn value_of(env: &Env, amount: i128, price_18: i128, asset_decimals: u32, base_decimals: u32) -> i128 {
    let num = big(env, amount).mul(&big(env, price_18)).mul(&pow10(env, base_decimals));
    small(env, &num.div(&pow10(env, asset_decimals).mul(&pow10(env, PRICE_DECIMALS))))
}

/// The asset a liquidator receives for repaying `paid`, bonus included, rounded down.
pub fn seize_for(env: &Env, paid: i128, bonus_bps: u32, price_18: i128, asset_decimals: u32, base_decimals: u32) -> i128 {
    let num = big(env, paid)
        .mul(&big(env, BPS + bonus_bps as i128))
        .mul(&pow10(env, asset_decimals))
        .mul(&pow10(env, PRICE_DECIMALS));
    let den = big(env, BPS).mul(&big(env, price_18)).mul(&pow10(env, base_decimals));
    small(env, &num.div(&den))
}

fn debt_of(env: &Env, scaled: i128, index: i128) -> i128 {
    mul_div_up(env, scaled, index, WAD)
}

impl Pool {
    /// Add interest up to `now`. The rate is the one that held since the last change.
    fn accrue(&mut self, env: &Env, now: u64) {
        if now <= self.accrued_at {
            return;
        }
        if self.scaled_debt > 0 {
            let rate = borrow_rate(env, self.cash, self.debt(env));
            self.index = grown_index(env, self.index, rate, now - self.accrued_at);
        }
        self.accrued_at = now;
    }

    fn debt(&self, env: &Env) -> i128 {
        mul_div(env, self.scaled_debt, self.index, WAD)
    }

    fn assets(&self, env: &Env) -> i128 {
        self.cash + self.debt(env)
    }

    fn shares_to_assets(&self, env: &Env, shares: i128) -> i128 {
        mul_div(env, shares, self.assets(env) + VIRTUAL_ASSETS, self.supply_shares + VIRTUAL_SHARES)
    }
}

// ----- contract ------------------------------------------------------------------------------

#[contract]
pub struct Lend;

#[contractimpl]
impl Lend {
    /// Fix the lent token (tUSDC), the two feeds and every asset's terms for good.
    pub fn __constructor(env: Env, base: Address, feed_a: Address, feed_b: Address, markets: Vec<MarketParams>) {
        let bad = || -> ! { panic_with_error!(&env, Error::BadConfig) };
        if feed_a == feed_b || markets.is_empty() || markets.len() > MAX_MARKETS {
            bad();
        }
        let feed_a_decimals = PriceFeedClient::new(&env, &feed_a).decimals();
        let feed_b_decimals = PriceFeedClient::new(&env, &feed_b).decimals();
        let base_decimals = token::Client::new(&env, &base).decimals();
        if feed_a_decimals > PRICE_DECIMALS || feed_b_decimals > PRICE_DECIMALS || base_decimals > 18 {
            bad();
        }
        let mut listed: Vec<Market> = Vec::new(&env);
        for p in markets.iter() {
            let decimals = token::Client::new(&env, &p.asset).decimals();
            // Between the loan limit and the liquidation limit there must be room, and a loan at its
            // liquidation limit must still cover the debt plus the liquidator's bonus.
            let covers_bonus = (p.liq_bps as i128) * (BPS + p.bonus_bps as i128) < BPS * BPS;
            if p.asset == base
                || decimals > 18
                || p.ltv_bps == 0
                || p.ltv_bps >= p.liq_bps
                || !covers_bonus
                || p.debt_cap <= 0
                || p.max_price <= 0
                || listed.iter().any(|m| m.params.asset == p.asset)
            {
                bad();
            }
            env.storage().instance().set(&DataKey::Totals(p.asset.clone()), &Loan::default());
            listed.push_back(Market { params: p, decimals });
        }
        let cfg = Config { base, base_decimals, feed_a, feed_a_decimals, feed_b, feed_b_decimals, markets: listed };
        let pool = Pool { cash: 0, supply_shares: 0, scaled_debt: 0, index: WAD, accrued_at: env.ledger().timestamp() };
        env.storage().instance().set(&DataKey::Config, &cfg);
        env.storage().instance().set(&DataKey::Pool, &pool);
        Self::keep_alive(&env);
    }

    // ----- suppliers -------------------------------------------------------------------------

    /// Put tUSDC in the pool. Returns the shares received. Needs no price.
    pub fn supply(env: Env, owner: Address, amount: i128) -> i128 {
        owner.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::BadAmount);
        }
        let cfg = Self::config(env.clone());
        let mut pool = Self::accrued(&env);
        let shares = mul_div(&env, amount, pool.supply_shares + VIRTUAL_SHARES, pool.assets(&env) + VIRTUAL_ASSETS);
        if shares <= 0 {
            panic_with_error!(&env, Error::BadAmount);
        }
        pool.supply_shares += shares;
        pool.cash += amount;
        Self::save_pool(&env, &pool);
        Self::save_shares(&env, &owner, Self::shares(&env, &owner) + shares);

        Self::pull(&env, &cfg.base, &owner, amount);
        Supplied { owner, amount, shares }.publish(&env);
        shares
    }

    /// Take tUSDC (with its interest) out. `amount` = i128::MAX takes everything. Returns the
    /// amount paid. Refused when borrowers have the money: the pool never pays part of a request.
    pub fn withdraw(env: Env, owner: Address, amount: i128) -> i128 {
        owner.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::BadAmount);
        }
        let cfg = Self::config(env.clone());
        let mut pool = Self::accrued(&env);
        let mine = Self::shares(&env, &owner);
        let balance = pool.shares_to_assets(&env, mine);
        let (paid, burnt) = if amount == i128::MAX {
            (balance, mine)
        } else {
            if amount > balance {
                panic_with_error!(&env, Error::NotEnoughSupplied);
            }
            (amount, mul_div_up(&env, amount, pool.supply_shares + VIRTUAL_SHARES, pool.assets(&env) + VIRTUAL_ASSETS))
        };
        if paid <= 0 {
            panic_with_error!(&env, Error::NotEnoughSupplied);
        }
        if paid > pool.cash {
            panic_with_error!(&env, Error::NotEnoughCash);
        }
        pool.supply_shares -= burnt;
        pool.cash -= paid;
        Self::save_pool(&env, &pool);
        Self::save_shares(&env, &owner, mine - burnt);

        Self::push(&env, &cfg.base, &owner, paid);
        Withdrawn { owner, amount: paid, shares: burnt }.publish(&env);
        paid
    }

    // ----- borrowers -------------------------------------------------------------------------

    /// Lock `lock` of `asset` and borrow `amount` tUSDC against the loan's collateral, in one step.
    /// Either may be 0. Adding collateral alone needs no price.
    pub fn borrow(env: Env, owner: Address, asset: Address, lock: i128, amount: i128) {
        owner.require_auth();
        if lock < 0 || amount < 0 || (lock == 0 && amount == 0) {
            panic_with_error!(&env, Error::BadAmount);
        }
        let cfg = Self::config(env.clone());
        let m = Self::market(&env, &cfg, &asset);
        let mut pool = Self::accrued(&env);
        let mut loan = Self::loan(&env, &owner, &asset);
        let mut totals = Self::totals(&env, &asset);
        loan.collateral += lock;
        totals.collateral += lock;
        if amount > 0 {
            if amount > pool.cash {
                panic_with_error!(&env, Error::NotEnoughCash);
            }
            let scaled = mul_div_up(&env, amount, WAD, pool.index);
            loan.scaled_debt += scaled;
            totals.scaled_debt += scaled;
            pool.scaled_debt += scaled;
            pool.cash -= amount;
            if debt_of(&env, totals.scaled_debt, pool.index) > m.params.debt_cap {
                panic_with_error!(&env, Error::DebtCapReached);
            }
            Self::require_within_ltv(&env, &cfg, &m, &loan, pool.index);
        }
        Self::save_pool(&env, &pool);
        Self::save_totals(&env, &asset, &totals);
        Self::save_loan(&env, &owner, &asset, &loan);

        if lock > 0 {
            Self::pull(&env, &asset, &owner, lock);
        }
        if amount > 0 {
            Self::push(&env, &cfg.base, &owner, amount);
        }
        Borrowed { owner, asset, locked: lock, amount }.publish(&env);
    }

    /// Repay up to `amount` tUSDC and take `unlock` of the collateral back, in one step. Either may
    /// be 0; `unlock` = i128::MAX takes all of it. Exactly `amount` is pulled and anything above the
    /// debt is returned in the same call, so a signed amount stays valid while interest accrues.
    /// Repaying needs no price; unlocking needs one only while a debt remains. Returns the amount repaid.
    pub fn repay(env: Env, owner: Address, asset: Address, amount: i128, unlock: i128) -> i128 {
        owner.require_auth();
        if amount < 0 || unlock < 0 || (amount == 0 && unlock == 0) {
            panic_with_error!(&env, Error::BadAmount);
        }
        let cfg = Self::config(env.clone());
        let m = Self::market(&env, &cfg, &asset);
        let mut pool = Self::accrued(&env);
        let mut loan = Self::loan(&env, &owner, &asset);
        let mut totals = Self::totals(&env, &asset);
        if amount > 0 && loan.scaled_debt == 0 {
            panic_with_error!(&env, Error::NothingOwed);
        }
        let paid = Self::pay_down(&env, &mut pool, &mut totals, &mut loan, amount);
        let out = if unlock == i128::MAX { loan.collateral } else { unlock };
        if out > loan.collateral || (unlock > 0 && out == 0) {
            panic_with_error!(&env, Error::NotEnoughCollateral);
        }
        loan.collateral -= out;
        totals.collateral -= out;
        if out > 0 && loan.scaled_debt > 0 {
            Self::require_within_ltv(&env, &cfg, &m, &loan, pool.index);
        }
        Self::save_pool(&env, &pool);
        Self::save_totals(&env, &asset, &totals);
        Self::save_loan(&env, &owner, &asset, &loan);

        if amount > 0 {
            Self::pull(&env, &cfg.base, &owner, amount);
        }
        if amount > paid {
            Self::push(&env, &cfg.base, &owner, amount - paid);
        }
        if out > 0 {
            Self::push(&env, &asset, &owner, out);
        }
        Repaid { owner, asset, amount: paid, unlocked: out }.publish(&env);
        paid
    }

    // ----- anyone ----------------------------------------------------------------------------

    /// Repay part of an unhealthy loan and receive that much of its collateral plus the bonus.
    ///
    /// - Refused while the loan is within its liquidation limit, or without a usable price.
    /// - At most half the debt per call, unless the loan is small or the collateral no longer covers
    ///   the debt plus the bonus. The unused part of `amount` is returned.
    /// - When no collateral is left, the rest of the debt is written off and suppliers bear it at once,
    ///   in proportion, instead of the last ones to leave.
    ///
    /// Returns (tUSDC paid, collateral received).
    pub fn liquidate(env: Env, liquidator: Address, owner: Address, asset: Address, amount: i128) -> (i128, i128) {
        liquidator.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::BadAmount);
        }
        let cfg = Self::config(env.clone());
        let m = Self::market(&env, &cfg, &asset);
        let mut pool = Self::accrued(&env);
        let mut loan = Self::loan(&env, &owner, &asset);
        let mut totals = Self::totals(&env, &asset);
        if loan.scaled_debt == 0 {
            panic_with_error!(&env, Error::NothingOwed);
        }
        let price = Self::price(&env, &cfg, &asset).unwrap_or_else(|e| panic_with_error!(&env, e));
        let debt = debt_of(&env, loan.scaled_debt, pool.index);
        let value = value_of(&env, loan.collateral, price, m.decimals, cfg.base_decimals);
        if debt <= mul_div(&env, value, m.params.liq_bps as i128, BPS) {
            panic_with_error!(&env, Error::Healthy);
        }
        // The debt that all of the collateral pays for once the bonus is taken off.
        let covered = mul_div_up(&env, value, BPS, BPS + m.params.bonus_bps as i128);
        let (paid, seized) = if covered < debt {
            if amount >= covered {
                (covered, loan.collateral)
            } else {
                (amount, seize_for(&env, amount, m.params.bonus_bps, price, m.decimals, cfg.base_decimals).min(loan.collateral))
            }
        } else {
            let small_loan = small(&env, &big(&env, SMALL_LOAN).mul(&pow10(&env, cfg.base_decimals)));
            let most = if debt <= small_loan { debt } else { mul_div_up(&env, debt, CLOSE_FACTOR_BPS, BPS) };
            let paid = amount.min(most);
            (paid, seize_for(&env, paid, m.params.bonus_bps, price, m.decimals, cfg.base_decimals).min(loan.collateral))
        };
        Self::pay_down(&env, &mut pool, &mut totals, &mut loan, paid);
        loan.collateral -= seized;
        totals.collateral -= seized;
        let mut written_off = 0;
        if loan.collateral == 0 && loan.scaled_debt > 0 {
            written_off = debt_of(&env, loan.scaled_debt, pool.index);
            pool.scaled_debt -= loan.scaled_debt;
            totals.scaled_debt -= loan.scaled_debt;
            loan.scaled_debt = 0;
        }
        Self::save_pool(&env, &pool);
        Self::save_totals(&env, &asset, &totals);
        Self::save_loan(&env, &owner, &asset, &loan);

        Self::pull(&env, &cfg.base, &liquidator, amount);
        if amount > paid {
            Self::push(&env, &cfg.base, &liquidator, amount - paid);
        }
        if seized > 0 {
            Self::push(&env, &asset, &liquidator, seized);
        }
        Liquidated { owner, asset, liquidator, paid, seized, written_off }.publish(&env);
        (paid, seized)
    }

    // ----- reads (interest included up to now) ---------------------------------------------------

    pub fn config(env: Env) -> Config {
        env.storage().instance().get(&DataKey::Config).unwrap()
    }

    pub fn pool(env: Env) -> PoolView {
        let cfg = Self::config(env.clone());
        let pool = Self::accrued(&env);
        let borrowed = pool.debt(&env);
        let util = utilisation(&env, pool.cash, borrowed);
        let rate = borrow_rate(&env, pool.cash, borrowed);
        let bps = |wad: i128| (wad / (WAD / BPS)) as u32;
        let mut markets = Vec::new(&env);
        for m in cfg.markets.iter() {
            let t = Self::totals(&env, &m.params.asset);
            markets.push_back(MarketView { borrowed: debt_of(&env, t.scaled_debt, pool.index), collateral: t.collateral, params: m.params });
        }
        PoolView {
            supplied: pool.assets(&env),
            borrowed,
            cash: pool.cash,
            utilisation_bps: bps(util),
            borrow_rate_bps: bps(rate),
            supply_rate_bps: bps(mul_div(&env, rate, util, WAD)),
            markets,
        }
    }

    /// Everything one person has here: supply, every loan, and the totals across them. Never fails
    /// because of a feed: an asset without a usable price says why in `price_reason`.
    pub fn account(env: Env, owner: Address) -> AccountView {
        let cfg = Self::config(env.clone());
        let pool = Self::accrued(&env);
        let mut out = AccountView {
            supplied: pool.shares_to_assets(&env, Self::shares(&env, &owner)),
            collateral_value: 0,
            borrowed: 0,
            lowest_health_bps: 0,
            loans: Vec::new(&env),
        };
        for m in cfg.markets.iter() {
            let v = Self::loan_view(&env, &cfg, &pool, &m, &Self::loan(&env, &owner, &m.params.asset));
            out.collateral_value += v.value;
            out.borrowed += v.debt;
            if v.debt > 0 && v.price > 0 && (out.lowest_health_bps == 0 || v.health_bps < out.lowest_health_bps) {
                out.lowest_health_bps = v.health_bps;
            }
            out.loans.push_back(v);
        }
        out
    }

    // ----- internals -----------------------------------------------------------------------------

    fn loan_view(env: &Env, cfg: &Config, pool: &Pool, m: &Market, loan: &Loan) -> LoanView {
        let debt = debt_of(env, loan.scaled_debt, pool.index);
        let mut v = LoanView {
            asset: m.params.asset.clone(),
            collateral: loan.collateral,
            debt,
            price_reason: 0,
            price: 0,
            value: 0,
            borrow_limit: 0,
            liq_limit: 0,
            can_borrow: 0,
            health_bps: 0,
            liq_price: 0,
        };
        if debt > 0 && loan.collateral > 0 {
            // Smallest price at which debt <= collateral value * liquidation share.
            let num = big(env, debt).mul(&pow10(env, m.decimals)).mul(&big(env, BPS));
            let den = big(env, loan.collateral).mul(&big(env, m.params.liq_bps as i128));
            v.liq_price = small(env, &num.add(&den).sub(&big(env, 1)).div(&den));
        }
        match Self::price(env, cfg, &m.params.asset) {
            Err(e) => v.price_reason = e as u32,
            Ok(p) => {
                v.price = small(env, &big(env, p).mul(&pow10(env, cfg.base_decimals)).div(&pow10(env, PRICE_DECIMALS)));
                v.value = value_of(env, loan.collateral, p, m.decimals, cfg.base_decimals);
                v.borrow_limit = mul_div(env, v.value, m.params.ltv_bps as i128, BPS);
                v.liq_limit = mul_div(env, v.value, m.params.liq_bps as i128, BPS);
                if debt > 0 {
                    v.health_bps = mul_div(env, v.liq_limit, BPS, debt);
                }
                if Self::above_cap(env, cfg, m, p) {
                    v.price_reason = Error::PriceAboveCap as u32;
                } else {
                    let room = m.params.debt_cap - debt_of(env, Self::totals(env, &m.params.asset).scaled_debt, pool.index);
                    // A new debt rounds up by at most index/1e18, rounded up.
                    v.can_borrow = ((v.borrow_limit - debt).min(room) - pool.index / WAD - 1).min(pool.cash).max(0);
                }
            }
        }
        v
    }

    fn accrued(env: &Env) -> Pool {
        let mut pool: Pool = env.storage().instance().get(&DataKey::Pool).unwrap();
        pool.accrue(env, env.ledger().timestamp());
        pool
    }

    fn save_pool(env: &Env, pool: &Pool) {
        env.storage().instance().set(&DataKey::Pool, pool);
        Self::keep_alive(env);
    }

    fn keep_alive(env: &Env) {
        let me = env.current_contract_address();
        env.deployer().extend_ttl_for_contract_instance(me.clone(), TTL_THRESHOLD, TTL_EXTEND_TO);
        env.deployer().extend_ttl_for_code(me, CODE_TTL_THRESHOLD, CODE_TTL_EXTEND_TO);
    }

    fn market(env: &Env, cfg: &Config, asset: &Address) -> Market {
        cfg.markets.iter().find(|m| m.params.asset == *asset).unwrap_or_else(|| panic_with_error!(env, Error::AssetNotListed))
    }

    fn totals(env: &Env, asset: &Address) -> Loan {
        env.storage().instance().get(&DataKey::Totals(asset.clone())).unwrap_or_default()
    }

    fn save_totals(env: &Env, asset: &Address, t: &Loan) {
        env.storage().instance().set(&DataKey::Totals(asset.clone()), t);
    }

    fn shares(env: &Env, owner: &Address) -> i128 {
        env.storage().persistent().get(&DataKey::Shares(owner.clone())).unwrap_or(0)
    }

    fn save_shares(env: &Env, owner: &Address, shares: i128) {
        let key = DataKey::Shares(owner.clone());
        env.storage().persistent().set(&key, &shares);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    fn loan(env: &Env, owner: &Address, asset: &Address) -> Loan {
        env.storage().persistent().get(&DataKey::Loan(owner.clone(), asset.clone())).unwrap_or_default()
    }

    fn save_loan(env: &Env, owner: &Address, asset: &Address, loan: &Loan) {
        let key = DataKey::Loan(owner.clone(), asset.clone());
        env.storage().persistent().set(&key, loan);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Take up to `amount` off a loan's debt everywhere it is recorded. Returns what was used.
    fn pay_down(env: &Env, pool: &mut Pool, totals: &mut Loan, loan: &mut Loan, amount: i128) -> i128 {
        let debt = debt_of(env, loan.scaled_debt, pool.index);
        let (paid, scaled) = if amount >= debt { (debt, loan.scaled_debt) } else { (amount, mul_div(env, amount, WAD, pool.index)) };
        loan.scaled_debt -= scaled;
        totals.scaled_debt -= scaled;
        pool.scaled_debt -= scaled;
        pool.cash += paid;
        paid
    }

    fn above_cap(env: &Env, cfg: &Config, m: &Market, price_18: i128) -> bool {
        big(env, price_18).mul(&pow10(env, cfg.base_decimals)) > big(env, m.params.max_price).mul(&pow10(env, PRICE_DECIMALS))
    }

    /// The loan must stay within the asset's loan-to-value limit at a usable price below the cap.
    fn require_within_ltv(env: &Env, cfg: &Config, m: &Market, loan: &Loan, index: i128) {
        let price = Self::price(env, cfg, &m.params.asset).unwrap_or_else(|e| panic_with_error!(env, e));
        if Self::above_cap(env, cfg, m, price) {
            panic_with_error!(env, Error::PriceAboveCap);
        }
        let value = value_of(env, loan.collateral, price, m.decimals, cfg.base_decimals);
        if debt_of(env, loan.scaled_debt, index) > mul_div(env, value, m.params.ltv_bps as i128, BPS) {
            panic_with_error!(env, Error::OverLimit);
        }
    }

    /// Both prices present, positive, fresh and within 1% of each other. Returns the lower, at 18 decimals.
    fn price(env: &Env, cfg: &Config, asset: &Address) -> Result<i128, Error> {
        let a = Self::read_feed(env, &cfg.feed_a, cfg.feed_a_decimals, asset)?;
        let b = Self::read_feed(env, &cfg.feed_b, cfg.feed_b_decimals, asset)?;
        let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
        if (hi - lo) * BPS > MAX_FEED_SPREAD_BPS * lo {
            return Err(Error::FeedsDisagree);
        }
        Ok(lo)
    }

    fn read_feed(env: &Env, feed: &Address, decimals: u32, asset: &Address) -> Result<i128, Error> {
        let now = env.ledger().timestamp();
        let pd = match PriceFeedClient::new(env, feed).try_lastprice(&Asset::Stellar(asset.clone())) {
            Ok(Ok(Some(pd))) => pd,
            _ => return Err(Error::FeedMissing),
        };
        // At most 1e12 whole tUSDC per asset, which keeps every later product in range.
        if pd.price <= 0 || pd.timestamp > now || pd.price > 1_000_000_000_000 * 10i128.pow(decimals) {
            return Err(Error::BadPrice);
        }
        if now - pd.timestamp > MAX_PRICE_AGE_SECS {
            return Err(Error::FeedStale);
        }
        Ok(pd.price * 10i128.pow(PRICE_DECIMALS - decimals))
    }

    /// Move `amount` in and require that exactly that much arrived.
    fn pull(env: &Env, token_id: &Address, from: &Address, amount: i128) {
        let me = env.current_contract_address();
        let t = token::Client::new(env, token_id);
        let before = t.balance(&me);
        t.transfer(from, &me, &amount);
        if t.balance(&me) - before != amount {
            panic_with_error!(env, Error::WrongReceipt);
        }
    }

    fn push(env: &Env, token_id: &Address, to: &Address, amount: i128) {
        token::Client::new(env, token_id).transfer(&env.current_contract_address(), to, &amount);
    }
}

#[cfg(test)]
mod test;
