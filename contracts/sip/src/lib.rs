//! Adjustable SIP (systematic investment plan): an employee's recurring buy of a listed
//! asset from their own public tUSDC. Build spec: docs/SIP-SPEC.md.
//!
//! - No admin and no upgrade function. The venue, both price feeds and the asset list are
//!   fixed in the constructor. Changing them means a new contract that employees move to.
//! - Only the plan's owner can create, change, skip, pause, resume or cancel it.
//! - Anyone may call `execute`. It makes at most one buy per period, on the owner's signed
//!   terms, and only when both feeds are fresh and agree. It measures what the owner really
//!   received and fails (undoing everything) if that is below the minimum.
//! - The employee gives this contract a capped, expiring tUSDC allowance. The contract can do
//!   one thing with it: buy the plan's asset on the fixed venue and deliver it to the owner.
#![no_std]

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token, vec, Address, Env, IntoVal,
    Symbol, Vec, I256,
};

// ----- limits fixed in code (docs/SIP-SPEC.md, "Decisions") ----------------------------

/// The only periods a plan may use: every 1, 2 and 4 weeks.
pub const PERIODS: [u64; 3] = [604_800, 1_209_600, 2_419_200];
/// Hard ceiling on a plan's slippage: 3%.
pub const MAX_SLIPPAGE_BPS: u32 = 300;
/// The two feeds may differ by at most 1% of the lower price.
pub const MAX_FEED_SPREAD_BPS: i128 = 100;
/// A price older than 10 minutes is stale.
pub const MAX_PRICE_AGE_SECS: u64 = 600;
/// Step-up is capped at 50% a year.
pub const MAX_STEP_UP_BPS: u32 = 5_000;
/// Plans one owner may hold (including stopped ones, which stay readable).
pub const MAX_PLANS_PER_OWNER: u32 = 50;
/// Seconds in a step-up year.
pub const YEAR_SECS: u64 = 31_536_000;
/// Feed prices are compared at 18 decimals.
const PRICE_DECIMALS: u32 = 18;
const BPS: i128 = 10_000;

const TTL_THRESHOLD: u32 = 518_400; // ~30 days
const TTL_EXTEND_TO: u32 = 3_110_400; // ~180 days, the testnet maximum

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotFound = 1,
    Paused = 2,
    Cancelled = 3,
    NotStarted = 4,
    Ended = 5,
    /// This period's buy already ran (or a missed period cannot be caught up).
    AlreadyRanThisPeriod = 6,
    /// The owner asked to skip this period.
    SkippedPeriod = 7,
    /// A feed has no price for the asset, or could not be read.
    FeedMissing = 8,
    /// A feed's price is older than 10 minutes.
    FeedStale = 9,
    /// The two feeds differ by more than 1%.
    FeedsDisagree = 10,
    /// A feed returned a zero, negative or future-dated price.
    BadPrice = 11,
    /// The feed price is above the owner's highest price.
    PriceAboveLimit = 12,
    /// The owner received less than the minimum after the swap.
    ReceivedTooLittle = 13,
    /// The owner's tUSDC allowance to this contract is below this run's amount (or has expired).
    AllowanceTooLow = 14,
    /// The owner's public tUSDC balance is below this run's amount.
    BalanceTooLow = 15,
    /// The owner cannot hold the asset yet (no trustline).
    NoTrustline = 16,
    /// Tokens were left in this contract after a run.
    LeftoverInContract = 17,
    AssetNotListed = 18,
    BadAmount = 19,
    BadPeriod = 20,
    BadDates = 21,
    SlippageTooHigh = 22,
    BadMaxPrice = 23,
    BadStepUp = 24,
    TooManyPlans = 25,
    BadConfig = 26,
    NotPaused = 27,
    NotActive = 28,
}

// ----- SEP-40 price feed interface (the subset this contract reads) ------------------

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

/// The two Soroswap router functions used. The router pulls `amount_in` from `to` and pays the output to `to`.
#[contractclient(name = "VenueClient")]
pub trait Venue {
    fn router_pair_for(env: Env, token_a: Address, token_b: Address) -> Address;
    fn swap_exact_tokens_for_tokens(env: Env, amount_in: i128, amount_out_min: i128, path: Vec<Address>, to: Address, deadline: u64) -> Vec<i128>;
}

// ----- data -----------------------------------------------------------------------

/// What the owner signs. Amounts are in the smallest unit of each token.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Terms {
    pub asset: Address,
    /// tUSDC spent per run, before any step-up.
    pub amount: i128,
    /// 604800, 1209600 or 2419200.
    pub period_secs: u64,
    pub start_at: u64,
    /// No buy at or after this time.
    pub end_at: u64,
    /// At most 300 (3%).
    pub max_slippage_bps: u32,
    /// Highest price, in tUSDC units per one whole asset. Limits what is really paid.
    pub max_price: Option<i128>,
    /// Yearly increase of `amount`, in basis points; 0 = none.
    pub step_up_bps: u32,
    /// Ceiling for the stepped-up amount (ignored when `step_up_bps` is 0).
    pub max_amount: i128,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Status {
    Active = 0,
    Paused = 1,
    Cancelled = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Plan {
    pub id: u64,
    pub owner: Address,
    pub terms: Terms,
    pub status: Status,
    /// Last period number used by a run, under the current schedule.
    pub last_period: Option<u64>,
    /// A period the owner asked to skip.
    pub skip_period: Option<u64>,
    pub runs: u32,
    pub total_in: i128,
    pub total_out: i128,
    /// Ledger time of the last run; 0 before the first.
    pub last_run_at: u64,
    pub created_at: u64,
}

/// What `execute` would do now. `reason` is 0 when it would buy, else an `Error` code.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Quote {
    pub ok: bool,
    pub reason: u32,
    pub period: u64,
    /// tUSDC this run would spend (after step-up).
    pub amount: i128,
    /// Least the owner must receive, in asset units.
    pub min_out: i128,
    /// Feed prices, tUSDC units per one whole asset; 0 when unread.
    pub price_low: i128,
    pub price_high: i128,
    /// When the next buy can happen (now, if `ok`).
    pub next_run_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ListedAsset {
    pub token: Address,
    pub decimals: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub venue: Address,
    pub base: Address,
    pub base_decimals: u32,
    pub feed_a: Address,
    pub feed_a_decimals: u32,
    pub feed_b: Address,
    pub feed_b_decimals: u32,
    pub assets: Vec<ListedAsset>,
}

#[contracttype]
enum DataKey {
    Config,
    NextId,
    Plan(u64),
    OwnerPlans(Address),
}

// ----- events ---------------------------------------------------------------------

#[contractevent(topics = ["sip_created"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PlanCreated {
    #[topic]
    pub owner: Address,
    pub id: u64,
    pub terms: Terms,
}

#[contractevent(topics = ["sip_updated"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PlanUpdated {
    #[topic]
    pub owner: Address,
    pub id: u64,
    pub terms: Terms,
}

#[contractevent(topics = ["sip_status"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PlanStatus {
    #[topic]
    pub owner: Address,
    pub id: u64,
    pub status: Status,
    pub skip_period: Option<u64>,
}

#[contractevent(topics = ["sip_bought"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Bought {
    #[topic]
    pub owner: Address,
    pub id: u64,
    pub period: u64,
    pub amount_in: i128,
    pub amount_out: i128,
    pub min_out: i128,
}

// ----- pure helpers (unit-tested directly) ------------------------------------------

/// The amount for a run in the period starting at `period_start`: `amount` raised by
/// `step_up_bps` for each full year since `start_at` (rounded down), never above `max_amount`.
pub fn stepped_amount(t: &Terms, period_start: u64) -> i128 {
    if t.step_up_bps == 0 {
        return t.amount;
    }
    let years = period_start.saturating_sub(t.start_at) / YEAR_SECS;
    let mut a = t.amount;
    let mut y = 0;
    while y < years && a < t.max_amount {
        a = a + a * t.step_up_bps as i128 / BPS;
        y += 1;
    }
    if a > t.max_amount {
        t.max_amount
    } else {
        a
    }
}

fn pow10(env: &Env, n: u32) -> I256 {
    I256::from_i32(env, 10).pow(n)
}

fn ceil_div(env: &Env, num: &I256, den: &I256) -> I256 {
    let one = I256::from_i32(env, 1);
    num.add(den).sub(&one).div(den)
}

/// `min_out`, rounded up, from the lower of the two feed prices (`price_low`, 18 decimals,
/// whole base per whole asset), less slippage; then raised to what `max_price` allows.
pub fn min_out_for(env: &Env, amount: i128, price_low_18: i128, slippage_bps: u32, max_price: Option<i128>, d_in: u32, d_out: u32) -> i128 {
    let amt = I256::from_i128(env, amount);
    let num = amt
        .mul(&pow10(env, d_out))
        .mul(&pow10(env, PRICE_DECIMALS))
        .mul(&I256::from_i128(env, BPS - slippage_bps as i128));
    let den = I256::from_i128(env, price_low_18).mul(&pow10(env, d_in)).mul(&I256::from_i128(env, BPS));
    let mut out = ceil_div(env, &num, &den);
    if let Some(mp) = max_price {
        let floor = ceil_div(env, &amt.mul(&pow10(env, d_out)), &I256::from_i128(env, mp));
        if floor > out {
            out = floor;
        }
    }
    out.to_i128().unwrap_or(i128::MAX)
}

/// An 18-decimal price as base-token units per whole asset (for `Quote` and the `max_price` check).
fn to_units(env: &Env, price_18: i128, d_in: u32) -> i128 {
    I256::from_i128(env, price_18).mul(&pow10(env, d_in)).div(&pow10(env, PRICE_DECIMALS)).to_i128().unwrap_or(i128::MAX)
}

fn current_period(t: &Terms, now: u64) -> u64 {
    (now - t.start_at) / t.period_secs
}

// ----- contract -------------------------------------------------------------------

struct Ready {
    period: u64,
    amount: i128,
    min_out: i128,
    price_low: i128,
    price_high: i128,
}

#[contract]
pub struct Sip;

#[contractimpl]
impl Sip {
    /// Fix the venue, the base token (tUSDC), the two feeds and the assets for good.
    pub fn __constructor(env: Env, venue: Address, base: Address, feed_a: Address, feed_b: Address, assets: Vec<Address>) {
        if feed_a == feed_b || assets.is_empty() || assets.len() > 10 || assets.contains(&base) {
            panic_with_error!(&env, Error::BadConfig);
        }
        let fa = PriceFeedClient::new(&env, &feed_a).decimals();
        let fb = PriceFeedClient::new(&env, &feed_b).decimals();
        if fa > PRICE_DECIMALS || fb > PRICE_DECIMALS {
            panic_with_error!(&env, Error::BadConfig);
        }
        let mut listed = Vec::new(&env);
        for a in assets.iter() {
            let decimals = token::Client::new(&env, &a).decimals();
            if decimals > 18 {
                panic_with_error!(&env, Error::BadConfig);
            }
            listed.push_back(ListedAsset { token: a, decimals });
        }
        let base_decimals = token::Client::new(&env, &base).decimals();
        if base_decimals > 18 {
            panic_with_error!(&env, Error::BadConfig);
        }
        let cfg = Config { venue, base, base_decimals, feed_a, feed_a_decimals: fa, feed_b, feed_b_decimals: fb, assets: listed };
        env.storage().instance().set(&DataKey::Config, &cfg);
        env.storage().instance().set(&DataKey::NextId, &1u64);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    // ----- owner functions -------------------------------------------------------

    pub fn create(env: Env, owner: Address, terms: Terms) -> u64 {
        owner.require_auth();
        let cfg = Self::config(env.clone());
        let now = env.ledger().timestamp();
        Self::validate(&env, &cfg, &terms, now);
        let okey = DataKey::OwnerPlans(owner.clone());
        let mut mine: Vec<u64> = env.storage().persistent().get(&okey).unwrap_or(Vec::new(&env));
        if mine.len() >= MAX_PLANS_PER_OWNER {
            panic_with_error!(&env, Error::TooManyPlans);
        }
        let id: u64 = env.storage().instance().get(&DataKey::NextId).unwrap();
        env.storage().instance().set(&DataKey::NextId, &(id + 1));
        let plan = Plan {
            id,
            owner: owner.clone(),
            terms: terms.clone(),
            status: Status::Active,
            last_period: None,
            skip_period: None,
            runs: 0,
            total_in: 0,
            total_out: 0,
            last_run_at: 0,
            created_at: now,
        };
        Self::save(&env, &plan);
        mine.push_back(id);
        env.storage().persistent().set(&okey, &mine);
        env.storage().persistent().extend_ttl(&okey, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        PlanCreated { owner, id, terms }.publish(&env);
        id
    }

    /// Change any term, from the next run. The period already used stays used under the new schedule.
    pub fn update(env: Env, id: u64, terms: Terms) {
        let mut plan = Self::load(&env, id);
        plan.owner.require_auth();
        if plan.status == Status::Cancelled {
            panic_with_error!(&env, Error::Cancelled);
        }
        let cfg = Self::config(env.clone());
        let now = env.ledger().timestamp();
        Self::validate(&env, &cfg, &terms, now);
        if terms.start_at != plan.terms.start_at || terms.period_secs != plan.terms.period_secs {
            // Re-number under the new schedule: the period holding the last run counts as used,
            // so a schedule change can never allow a second buy in the same period.
            plan.last_period = if plan.last_run_at > 0 && plan.last_run_at >= terms.start_at {
                Some((plan.last_run_at - terms.start_at) / terms.period_secs)
            } else {
                None
            };
            plan.skip_period = None;
        }
        plan.terms = terms.clone();
        Self::save(&env, &plan);
        PlanUpdated { owner: plan.owner, id, terms }.publish(&env);
    }

    /// Skip the next buy: this period's if it has not run yet, otherwise the following one.
    pub fn skip_next(env: Env, id: u64) {
        let mut plan = Self::load(&env, id);
        plan.owner.require_auth();
        if plan.status == Status::Cancelled {
            panic_with_error!(&env, Error::Cancelled);
        }
        let now = env.ledger().timestamp();
        let next = if now < plan.terms.start_at {
            0
        } else {
            let p = current_period(&plan.terms, now);
            match plan.last_period {
                Some(l) if l >= p => p + 1,
                _ => p,
            }
        };
        plan.skip_period = Some(next);
        Self::save(&env, &plan);
        Self::status_event(&env, &plan);
    }

    pub fn pause(env: Env, id: u64) {
        let mut plan = Self::load(&env, id);
        plan.owner.require_auth();
        if plan.status != Status::Active {
            panic_with_error!(&env, Error::NotActive);
        }
        plan.status = Status::Paused;
        Self::save(&env, &plan);
        Self::status_event(&env, &plan);
    }

    pub fn resume(env: Env, id: u64) {
        let mut plan = Self::load(&env, id);
        plan.owner.require_auth();
        if plan.status != Status::Paused {
            panic_with_error!(&env, Error::NotPaused);
        }
        plan.status = Status::Active;
        Self::save(&env, &plan);
        Self::status_event(&env, &plan);
    }

    /// Final: a cancelled plan never runs again and cannot be changed.
    pub fn cancel(env: Env, id: u64) {
        let mut plan = Self::load(&env, id);
        plan.owner.require_auth();
        if plan.status == Status::Cancelled {
            panic_with_error!(&env, Error::Cancelled);
        }
        plan.status = Status::Cancelled;
        Self::save(&env, &plan);
        Self::status_event(&env, &plan);
    }

    // ----- anyone ----------------------------------------------------------------

    /// Make this period's buy if every rule passes. Returns (tUSDC spent, asset received).
    pub fn execute(env: Env, id: u64) -> (i128, i128) {
        let mut plan = Self::load(&env, id);
        let now = env.ledger().timestamp();
        // Rules 1 and 2: plan state and one run per period. No other contract is called yet.
        let period = Self::check_schedule(&plan, now).unwrap_or_else(|e| panic_with_error!(&env, e));
        // Rule 6: the period is used before any other contract is called.
        plan.last_period = Some(period);
        plan.last_run_at = now;
        Self::save(&env, &plan);

        let cfg = Self::config(env.clone());
        // Rules 3 to 5: both feeds, min_out from the lower price, max_price floor; then allowance and balance.
        let r = Self::check_market(&env, &cfg, &plan, period, now).unwrap_or_else(|e| panic_with_error!(&env, e));

        let me = env.current_contract_address();
        let base = token::Client::new(&env, &cfg.base);
        let asset = token::Client::new(&env, &plan.terms.asset);
        let owner = plan.owner.clone();
        let base_before = base.balance(&me);
        let asset_before = asset.balance(&me);
        let owner_before = asset.balance(&owner);

        // Rule 7: pull exactly `amount`, swap on the fixed venue.
        base.transfer_from(&me, &owner, &me, &r.amount);
        let venue = VenueClient::new(&env, &cfg.venue);
        let pair = venue.router_pair_for(&cfg.base, &plan.terms.asset);
        env.authorize_as_current_contract(vec![
            &env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: cfg.base.clone(),
                    fn_name: Symbol::new(&env, "transfer"),
                    args: vec![&env, me.into_val(&env), pair.into_val(&env), r.amount.into_val(&env)],
                },
                sub_invocations: Vec::new(&env),
            }),
        ]);
        let path = vec![&env, cfg.base.clone(), plan.terms.asset.clone()];
        // The venue's own return value is ignored: only measured balances count.
        venue.swap_exact_tokens_for_tokens(&r.amount, &r.min_out, &path, &me, &(now + 300));

        // Deliver everything that arrived to the owner; refund any input the venue did not take.
        let got = asset.balance(&me) - asset_before;
        if got > 0 {
            asset.transfer(&me, &owner, &got);
        }
        let unspent = base.balance(&me) - base_before;
        if unspent > 0 {
            base.transfer(&me, &owner, &unspent);
        }
        // Rule 8: measure what the owner actually received.
        let received = asset.balance(&owner) - owner_before;
        if received < r.min_out {
            panic_with_error!(&env, Error::ReceivedTooLittle);
        }
        // Rule 9: nothing stays in the contract.
        if base.balance(&me) != base_before || asset.balance(&me) != asset_before {
            panic_with_error!(&env, Error::LeftoverInContract);
        }

        let spent = r.amount - unspent;
        plan.runs += 1;
        plan.total_in += spent;
        plan.total_out += received;
        Self::save(&env, &plan);
        Bought { owner, id, period, amount_in: spent, amount_out: received, min_out: r.min_out }.publish(&env);
        (spent, received)
    }

    // ----- reads -----------------------------------------------------------------

    pub fn plan(env: Env, id: u64) -> Plan {
        Self::load(&env, id)
    }

    pub fn plans_of(env: Env, owner: Address) -> Vec<u64> {
        env.storage().persistent().get(&DataKey::OwnerPlans(owner)).unwrap_or(Vec::new(&env))
    }

    /// Number of plans ever created (ids run from 1 to this).
    pub fn plan_count(env: Env) -> u64 {
        let next: u64 = env.storage().instance().get(&DataKey::NextId).unwrap_or(1);
        next - 1
    }

    pub fn config(env: Env) -> Config {
        env.storage().instance().get(&DataKey::Config).unwrap()
    }

    /// Whether `execute` would buy now and, if not, why. Never fails.
    pub fn quote(env: Env, id: u64) -> Quote {
        let now = env.ledger().timestamp();
        let mut q = Quote { ok: false, reason: 0, period: 0, amount: 0, min_out: 0, price_low: 0, price_high: 0, next_run_at: 0 };
        let plan: Plan = match env.storage().persistent().get(&DataKey::Plan(id)) {
            Some(p) => p,
            None => {
                q.reason = Error::NotFound as u32;
                return q;
            }
        };
        q.next_run_at = Self::next_run_at(&plan, now);
        let period = match Self::check_schedule(&plan, now) {
            Ok(p) => p,
            Err(e) => {
                q.reason = e as u32;
                q.amount = stepped_amount(&plan.terms, q.next_run_at);
                return q;
            }
        };
        q.period = period;
        let cfg = Self::config(env.clone());
        match Self::check_market(&env, &cfg, &plan, period, now) {
            Ok(r) => {
                q.ok = true;
                q.amount = r.amount;
                q.min_out = r.min_out;
                q.price_low = r.price_low;
                q.price_high = r.price_high;
            }
            Err(e) => {
                q.reason = e as u32;
                q.amount = stepped_amount(&plan.terms, plan.terms.start_at + period * plan.terms.period_secs);
                if let Ok((lo, hi)) = Self::prices(&env, &cfg, &plan.terms.asset, now) {
                    q.price_low = to_units(&env, lo, cfg.base_decimals);
                    q.price_high = to_units(&env, hi, cfg.base_decimals);
                }
            }
        }
        q
    }

    // ----- internals -------------------------------------------------------------

    fn load(env: &Env, id: u64) -> Plan {
        env.storage().persistent().get(&DataKey::Plan(id)).unwrap_or_else(|| panic_with_error!(env, Error::NotFound))
    }

    fn save(env: &Env, plan: &Plan) {
        let key = DataKey::Plan(plan.id);
        env.storage().persistent().set(&key, plan);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    fn status_event(env: &Env, plan: &Plan) {
        PlanStatus { owner: plan.owner.clone(), id: plan.id, status: plan.status, skip_period: plan.skip_period }.publish(env);
    }

    fn validate(env: &Env, cfg: &Config, t: &Terms, now: u64) {
        if !cfg.assets.iter().any(|a| a.token == t.asset) {
            panic_with_error!(env, Error::AssetNotListed);
        }
        if t.amount <= 0 {
            panic_with_error!(env, Error::BadAmount);
        }
        if !PERIODS.contains(&t.period_secs) {
            panic_with_error!(env, Error::BadPeriod);
        }
        if t.end_at <= t.start_at || t.end_at <= now {
            panic_with_error!(env, Error::BadDates);
        }
        if t.max_slippage_bps > MAX_SLIPPAGE_BPS {
            panic_with_error!(env, Error::SlippageTooHigh);
        }
        if let Some(mp) = t.max_price {
            if mp <= 0 {
                panic_with_error!(env, Error::BadMaxPrice);
            }
        }
        if t.step_up_bps > MAX_STEP_UP_BPS || (t.step_up_bps > 0 && t.max_amount < t.amount) {
            panic_with_error!(env, Error::BadStepUp);
        }
    }

    /// Rules 1 and 2. Returns the period number a run would use.
    fn check_schedule(plan: &Plan, now: u64) -> Result<u64, Error> {
        match plan.status {
            Status::Cancelled => return Err(Error::Cancelled),
            Status::Paused => return Err(Error::Paused),
            Status::Active => {}
        }
        if now < plan.terms.start_at {
            return Err(Error::NotStarted);
        }
        if now >= plan.terms.end_at {
            return Err(Error::Ended);
        }
        let p = current_period(&plan.terms, now);
        if let Some(l) = plan.last_period {
            if p <= l {
                return Err(Error::AlreadyRanThisPeriod);
            }
        }
        if plan.skip_period == Some(p) {
            return Err(Error::SkippedPeriod);
        }
        Ok(p)
    }

    fn next_run_at(plan: &Plan, now: u64) -> u64 {
        let t = &plan.terms;
        if now < t.start_at {
            return t.start_at;
        }
        let p = current_period(t, now);
        let used = plan.last_period.map(|l| l >= p).unwrap_or(false) || plan.skip_period == Some(p);
        if used {
            t.start_at + (p + 1) * t.period_secs
        } else {
            now
        }
    }

    /// Rule 3: both prices present, positive, fresh, and within 1% of each other. Returns (low, high) at 18 decimals.
    fn prices(env: &Env, cfg: &Config, asset: &Address, now: u64) -> Result<(i128, i128), Error> {
        let a = Self::read_feed(env, &cfg.feed_a, cfg.feed_a_decimals, asset, now)?;
        let b = Self::read_feed(env, &cfg.feed_b, cfg.feed_b_decimals, asset, now)?;
        let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
        if (hi - lo) * BPS > MAX_FEED_SPREAD_BPS * lo {
            return Err(Error::FeedsDisagree);
        }
        Ok((lo, hi))
    }

    fn read_feed(env: &Env, feed: &Address, decimals: u32, asset: &Address, now: u64) -> Result<i128, Error> {
        let pd = match PriceFeedClient::new(env, feed).try_lastprice(&Asset::Stellar(asset.clone())) {
            Ok(Ok(Some(pd))) => pd,
            _ => return Err(Error::FeedMissing),
        };
        if pd.price <= 0 || pd.timestamp > now {
            return Err(Error::BadPrice);
        }
        if now - pd.timestamp > MAX_PRICE_AGE_SECS {
            return Err(Error::FeedStale);
        }
        // At most 1e20 before scaling keeps every later product inside i128.
        if pd.price > 100_000_000_000_000_000_000 {
            return Err(Error::BadPrice);
        }
        Ok(pd.price * 10i128.pow(PRICE_DECIMALS - decimals))
    }

    /// Rules 3 to 5, then the owner's allowance, balance and trustline.
    fn check_market(env: &Env, cfg: &Config, plan: &Plan, period: u64, now: u64) -> Result<Ready, Error> {
        let t = &plan.terms;
        let listed = cfg.assets.iter().find(|a| a.token == t.asset).ok_or(Error::AssetNotListed)?;
        let amount = stepped_amount(t, t.start_at + period * t.period_secs);
        let (lo, hi) = Self::prices(env, cfg, &t.asset, now)?;
        let price_low = to_units(env, lo, cfg.base_decimals);
        let price_high = to_units(env, hi, cfg.base_decimals);
        if let Some(mp) = t.max_price {
            // Compare exactly at 18 decimals: lo / 1e18 > mp / 10^d_in.
            let lhs = I256::from_i128(env, lo).mul(&pow10(env, cfg.base_decimals));
            let rhs = I256::from_i128(env, mp).mul(&pow10(env, PRICE_DECIMALS));
            if lhs > rhs {
                return Err(Error::PriceAboveLimit);
            }
        }
        let min_out = min_out_for(env, amount, lo, t.max_slippage_bps, t.max_price, cfg.base_decimals, listed.decimals);
        let base = token::Client::new(env, &cfg.base);
        let me = env.current_contract_address();
        if base.allowance(&plan.owner, &me) < amount {
            return Err(Error::AllowanceTooLow);
        }
        match base.try_balance(&plan.owner) {
            Ok(Ok(b)) if b >= amount => {}
            _ => return Err(Error::BalanceTooLow),
        }
        match token::Client::new(env, &t.asset).try_balance(&plan.owner) {
            Ok(Ok(_)) => {}
            _ => return Err(Error::NoTrustline),
        }
        Ok(Ready { period, amount, min_out, price_low, price_high })
    }
}

#[cfg(test)]
mod test;
