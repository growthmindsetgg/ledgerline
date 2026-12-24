extern crate std;

use super::*;
use sip_mock_feed::{Asset as FeedAsset, MockPriceFeed, MockPriceFeedClient};
use sip_mock_venue::{Mode, MockVenue, MockVenueClient};
use soroban_sdk::testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke};
use soroban_sdk::{token::StellarAssetClient, IntoVal};

const UNIT: i128 = 10_000_000; // 7 decimals
const WEEK: u64 = 604_800;
const T0: u64 = 1_800_000_000;
const FEED_DEC: u32 = 14;

/// 2.0 tUSDC per whole asset, at the feeds' 14 decimals.
const P2: i128 = 2 * 100_000_000_000_000;

fn ce(e: Error) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(e as u32)
}

struct T {
    env: Env,
    sip: SipClient<'static>,
    sip_id: Address,
    base: Address,
    asset: Address,
    unlisted: Address,
    feed_a: MockPriceFeedClient<'static>,
    feed_b: MockPriceFeedClient<'static>,
    venue: MockVenueClient<'static>,
    venue_id: Address,
    owner: Address,
}

impl T {
    fn new() -> T {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(T0);
        env.ledger().set_sequence_number(100);
        let admin = Address::generate(&env);
        let base = env.register_stellar_asset_contract_v2(admin.clone()).address();
        let asset = env.register_stellar_asset_contract_v2(admin.clone()).address();
        let unlisted = env.register_stellar_asset_contract_v2(admin.clone()).address();
        let usd = FeedAsset::Other(Symbol::new(&env, "USD"));
        let fa = env.register(MockPriceFeed, (Address::generate(&env), usd.clone(), FEED_DEC));
        let fb = env.register(MockPriceFeed, (Address::generate(&env), usd, FEED_DEC));
        let venue_id = env.register(MockVenue, (admin.clone(),));
        let venue = MockVenueClient::new(&env, &venue_id);
        // Honest venue: 1 asset for 2 tUSDC.
        venue.set_mode(&Mode { rate_num: 1, rate_den: 2, deliver_bps: 10_000, claim_bps: 10_000 });
        let sip_id = env.register(Sip, (venue_id.clone(), base.clone(), fa.clone(), fb.clone(), vec![&env, asset.clone()]));
        let owner = Address::generate(&env);
        StellarAssetClient::new(&env, &base).mint(&owner, &(1_000 * UNIT));
        StellarAssetClient::new(&env, &asset).mint(&venue_id, &(1_000_000 * UNIT));
        token::Client::new(&env, &base).approve(&owner, &sip_id, &(500 * UNIT), &10_000);
        let t = T {
            sip: SipClient::new(&env, &sip_id),
            feed_a: MockPriceFeedClient::new(&env, &fa),
            feed_b: MockPriceFeedClient::new(&env, &fb),
            venue,
            venue_id,
            sip_id,
            base,
            asset,
            unlisted,
            owner,
            env,
        };
        t.set_prices(P2, P2);
        t
    }

    fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }

    fn set_prices(&self, a: i128, b: i128) {
        let now = self.now();
        self.set_prices_at(a, now, b, now);
    }

    fn set_prices_at(&self, a: i128, ta: u64, b: i128, tb: u64) {
        let key = FeedAsset::Stellar(self.asset.clone());
        self.feed_a.set_price(&key, &a, &ta);
        self.feed_b.set_price(&key, &b, &tb);
    }

    /// Move the clock and refresh both feeds at the base price.
    fn advance(&self, secs: u64) {
        self.env.ledger().set_timestamp(self.now() + secs);
        self.set_prices(P2, P2);
    }

    fn terms(&self, amount: i128) -> Terms {
        Terms {
            asset: self.asset.clone(),
            amount,
            period_secs: WEEK,
            start_at: self.now(),
            end_at: self.now() + 52 * WEEK,
            max_slippage_bps: 100,
            max_price: None,
            step_up_bps: 0,
            max_amount: 0,
        }
    }

    fn create(&self, terms: &Terms) -> u64 {
        self.sip.create(&self.owner, terms)
    }

    fn bal(&self, token: &Address, who: &Address) -> i128 {
        token::Client::new(&self.env, token).balance(who)
    }

    /// Execute with no mocked auth at all: proves the contract authorizes its own nested transfer.
    fn execute_strict(&self, id: u64) -> Result<(i128, i128), Error> {
        self.env.set_auths(&[]);
        let r = self.sip.try_execute(&id);
        self.env.mock_all_auths();
        match r {
            Ok(Ok(v)) => Ok(v),
            Err(Ok(e)) => Err(Error::try_from(e).unwrap_or_else(|_| panic!("not a SIP error: {e:?}"))),
            other => panic!("unexpected result {other:?}"),
        }
    }

    fn reason(&self, id: u64) -> u32 {
        self.sip.quote(&id).reason
    }

    fn venue_mode(&self, deliver_bps: u32, claim_bps: u32) {
        self.venue.set_mode(&Mode { rate_num: 1, rate_den: 2, deliver_bps, claim_bps });
    }
}

// ----- the honest path ------------------------------------------------------------

#[test]
fn honest_buy_delivers_to_owner_and_leaves_nothing() {
    let t = T::new();
    let id = t.create(&t.terms(100 * UNIT));
    let q = t.sip.quote(&id);
    assert!(q.ok, "quote: {q:?}");
    assert_eq!(q.reason, 0);
    assert_eq!(q.amount, 100 * UNIT);
    assert_eq!(q.min_out, 495_000_000); // 50 * 0.99
    assert_eq!(q.price_low, 2 * UNIT);

    let (spent, got) = t.execute_strict(id).unwrap();
    assert_eq!(spent, 100 * UNIT);
    assert_eq!(got, 50 * UNIT);
    assert_eq!(t.bal(&t.asset, &t.owner), 50 * UNIT);
    assert_eq!(t.bal(&t.base, &t.owner), 900 * UNIT);
    // Rule 9: nothing stays in the contract.
    assert_eq!(t.bal(&t.base, &t.sip_id), 0);
    assert_eq!(t.bal(&t.asset, &t.sip_id), 0);
    let p = t.sip.plan(&id);
    assert_eq!((p.runs, p.total_in, p.total_out, p.last_period), (1, 100 * UNIT, 50 * UNIT, Some(0)));
    assert_eq!(t.sip.plans_of(&t.owner), vec![&t.env, id]);
    assert_eq!(t.sip.plan_count(), 1);
}

#[test]
fn execute_needs_nobody_signature() {
    // execute_strict runs with an empty auth set; a stranger can be the transaction source.
    let t = T::new();
    let id = t.create(&t.terms(10 * UNIT));
    assert!(t.execute_strict(id).is_ok());
}

// ----- one run per period --------------------------------------------------------

#[test]
fn same_period_twice_refused() {
    let t = T::new();
    let id = t.create(&t.terms(10 * UNIT));
    t.execute_strict(id).unwrap();
    assert_eq!(t.execute_strict(id), Err(Error::AlreadyRanThisPeriod));
    assert_eq!(t.reason(id), Error::AlreadyRanThisPeriod as u32);
    t.advance(WEEK - 1);
    assert_eq!(t.execute_strict(id), Err(Error::AlreadyRanThisPeriod));
    t.advance(1);
    assert!(t.execute_strict(id).is_ok());
    assert_eq!(t.sip.quote(&id).next_run_at, T0 + 2 * WEEK);
}

#[test]
fn three_missed_periods_make_one_buy() {
    let t = T::new();
    let mut terms = t.terms(10 * UNIT);
    terms.start_at = t.now() - 3 * WEEK - WEEK / 2; // periods 0, 1 and 2 were missed
    let id = t.create(&terms);
    assert_eq!(t.sip.quote(&id).period, 3);
    t.execute_strict(id).unwrap();
    assert_eq!(t.execute_strict(id), Err(Error::AlreadyRanThisPeriod));
    let p = t.sip.plan(&id);
    assert_eq!((p.runs, p.last_period), (1, Some(3)));
    assert_eq!(t.bal(&t.asset, &t.owner), 5 * UNIT);
}

#[test]
fn schedule_change_does_not_allow_a_second_buy() {
    let t = T::new();
    let mut terms = t.terms(10 * UNIT);
    let id = t.create(&terms);
    t.execute_strict(id).unwrap();
    t.advance(WEEK + 10);
    // Every 2 weeks from the same start: the run at T0 is in period 0, and now is still period 0.
    terms.period_secs = 2 * WEEK;
    t.sip.update(&id, &terms);
    assert_eq!(t.execute_strict(id), Err(Error::AlreadyRanThisPeriod));
    // Moving the start into the past cannot re-open the period that holds the last run either.
    terms.start_at = T0 - WEEK;
    terms.period_secs = WEEK;
    t.sip.update(&id, &terms);
    // Last run at T0 is period 1 of the new schedule; now (T0 + 1w + 10) is period 2.
    assert_eq!(t.sip.plan(&id).last_period, Some(1));
    assert!(t.execute_strict(id).is_ok());
    assert_eq!(t.execute_strict(id), Err(Error::AlreadyRanThisPeriod));
}

// ----- feeds -----------------------------------------------------------------------

#[test]
fn price_100x_up_on_one_feed_refused() {
    let t = T::new();
    let id = t.create(&t.terms(10 * UNIT));
    t.set_prices(P2 * 100, P2);
    assert_eq!(t.reason(id), Error::FeedsDisagree as u32);
    assert_eq!(t.execute_strict(id), Err(Error::FeedsDisagree));
    t.set_prices(P2, P2 * 100);
    assert_eq!(t.execute_strict(id), Err(Error::FeedsDisagree));
}

#[test]
fn price_100x_down_on_one_feed_refused() {
    let t = T::new();
    let id = t.create(&t.terms(10 * UNIT));
    t.set_prices(P2 / 100, P2);
    assert_eq!(t.execute_strict(id), Err(Error::FeedsDisagree));
    t.set_prices(P2, P2 / 100);
    assert_eq!(t.execute_strict(id), Err(Error::FeedsDisagree));
    // Nothing moved and the period is still open.
    assert_eq!(t.bal(&t.base, &t.owner), 1_000 * UNIT);
    assert_eq!(t.sip.plan(&id).last_period, None);
}

#[test]
fn feeds_within_one_percent_pass_and_just_over_fail() {
    let t = T::new();
    let id = t.create(&t.terms(10 * UNIT));
    t.set_prices(P2, P2 + P2 / 100); // exactly 1%
    assert!(t.sip.quote(&id).ok);
    t.set_prices(P2 + P2 / 100 + 1, P2); // just over 1%
    assert_eq!(t.reason(id), Error::FeedsDisagree as u32);
}

#[test]
fn stale_feed_refused() {
    let t = T::new();
    let id = t.create(&t.terms(10 * UNIT));
    let now = t.now();
    t.set_prices_at(P2, now, P2, now - MAX_PRICE_AGE_SECS); // exactly 10 minutes: still fresh
    assert!(t.sip.quote(&id).ok);
    t.set_prices_at(P2, now, P2, now - MAX_PRICE_AGE_SECS - 1);
    assert_eq!(t.execute_strict(id), Err(Error::FeedStale));
    t.set_prices_at(P2, now - 3_600, P2, now);
    assert_eq!(t.execute_strict(id), Err(Error::FeedStale));
}

#[test]
fn missing_or_zero_price_refused() {
    let t = T::new();
    let mut terms = t.terms(10 * UNIT);
    let id = t.create(&terms);
    t.set_prices(0, P2);
    assert_eq!(t.execute_strict(id), Err(Error::BadPrice));
    t.set_prices(-5, P2);
    assert_eq!(t.reason(id), Error::BadPrice as u32);
    // A listed asset the feeds have never priced.
    let env = &t.env;
    let admin = Address::generate(env);
    let fresh = env.register_stellar_asset_contract_v2(admin).address();
    let usd = FeedAsset::Other(Symbol::new(env, "USD"));
    let fa = env.register(MockPriceFeed, (Address::generate(env), usd.clone(), FEED_DEC));
    let fb = env.register(MockPriceFeed, (Address::generate(env), usd, FEED_DEC));
    let sip2 = SipClient::new(env, &env.register(Sip, (t.venue_id.clone(), t.base.clone(), fa, fb, vec![env, fresh.clone()])));
    terms.asset = fresh;
    let id2 = sip2.create(&t.owner, &terms);
    assert_eq!(sip2.quote(&id2).reason, Error::FeedMissing as u32);
}

// ----- the venue -------------------------------------------------------------------

#[test]
fn venue_delivering_less_than_min_out_refused_and_money_returned() {
    let t = T::new();
    let id = t.create(&t.terms(100 * UNIT));
    t.venue_mode(9_000, 10_000); // claims 50, delivers 45
    assert_eq!(t.execute_strict(id), Err(Error::ReceivedTooLittle));
    assert_eq!(t.bal(&t.base, &t.owner), 1_000 * UNIT);
    assert_eq!(t.bal(&t.asset, &t.owner), 0);
    assert_eq!(t.sip.plan(&id).last_period, None);
    assert_eq!(t.sip.plan(&id).runs, 0);
}

#[test]
fn venue_delivering_nothing_refused() {
    let t = T::new();
    let id = t.create(&t.terms(100 * UNIT));
    t.venue_mode(0, 10_000);
    assert_eq!(t.execute_strict(id), Err(Error::ReceivedTooLittle));
    assert_eq!(t.bal(&t.base, &t.owner), 1_000 * UNIT);
}

#[test]
fn venue_claiming_below_min_out_fails_inside_the_venue() {
    let t = T::new();
    let id = t.create(&t.terms(100 * UNIT));
    t.venue_mode(9_000, 9_000);
    assert!(t.sip.try_execute(&id).is_err());
    assert_eq!(t.bal(&t.base, &t.owner), 1_000 * UNIT);
}

#[test]
fn venue_within_slippage_passes() {
    let t = T::new();
    let id = t.create(&t.terms(100 * UNIT));
    t.venue_mode(9_900, 9_900); // exactly 1% short
    let (_, got) = t.execute_strict(id).unwrap();
    assert_eq!(got, 495_000_000);
}

// ----- the owner's controls ----------------------------------------------------------

#[test]
fn paused_cancelled_and_ended_plans_refused() {
    let t = T::new();
    let mut terms = t.terms(10 * UNIT);
    terms.end_at = t.now() + 3 * WEEK;
    let id = t.create(&terms);
    t.sip.pause(&id);
    assert_eq!(t.execute_strict(id), Err(Error::Paused));
    assert_eq!(t.sip.try_pause(&id), Err(Ok(ce(Error::NotActive))));
    t.sip.resume(&id);
    assert!(t.execute_strict(id).is_ok());

    t.advance(3 * WEEK);
    assert_eq!(t.execute_strict(id), Err(Error::Ended));

    let id2 = t.create(&t.terms(10 * UNIT));
    t.sip.cancel(&id2);
    assert_eq!(t.execute_strict(id2), Err(Error::Cancelled));
    assert_eq!(t.sip.try_resume(&id2), Err(Ok(ce(Error::NotPaused))));
    assert_eq!(t.sip.try_update(&id2, &t.terms(10 * UNIT)), Err(Ok(ce(Error::Cancelled))));
    assert_eq!(t.sip.try_cancel(&id2), Err(Ok(ce(Error::Cancelled))));
}

#[test]
fn not_started_plan_waits() {
    let t = T::new();
    let mut terms = t.terms(10 * UNIT);
    terms.start_at = t.now() + 3_600;
    terms.end_at = terms.start_at + 10 * WEEK;
    let id = t.create(&terms);
    let q = t.sip.quote(&id);
    assert_eq!(q.reason, Error::NotStarted as u32);
    assert_eq!(q.next_run_at, terms.start_at);
    t.advance(3_600);
    assert!(t.execute_strict(id).is_ok());
}

#[test]
fn skip_next_skips_one_period() {
    let t = T::new();
    let id = t.create(&t.terms(10 * UNIT));
    t.sip.skip_next(&id);
    assert_eq!(t.sip.plan(&id).skip_period, Some(0));
    assert_eq!(t.execute_strict(id), Err(Error::SkippedPeriod));
    assert_eq!(t.sip.quote(&id).next_run_at, T0 + WEEK);
    t.advance(WEEK);
    assert!(t.execute_strict(id).is_ok());
    // After this period's buy, skip_next means the following period.
    t.sip.skip_next(&id);
    assert_eq!(t.sip.plan(&id).skip_period, Some(2));
}

fn owner_only_auth<'a>(who: &'a Address, contract: &'a Address, fn_name: &'a str, args: soroban_sdk::Vec<soroban_sdk::Val>) -> [MockAuth<'a>; 1] {
    let invoke = std::boxed::Box::leak(std::boxed::Box::new(MockAuthInvoke { contract, fn_name, args, sub_invokes: &[] }));
    [MockAuth { address: who, invoke }]
}

#[test]
fn stranger_or_employer_cannot_update_or_stop() {
    let t = T::new();
    let id = t.create(&t.terms(10 * UNIT));
    let mut evil = t.terms(10 * UNIT);
    evil.amount = 400 * UNIT;
    evil.max_slippage_bps = 300;
    for who in [Address::generate(&t.env), Address::generate(&t.env)] {
        // `who` signs; the owner does not.
        t.env.mock_auths(&owner_only_auth(&who, &t.sip_id, "update", (id, evil.clone()).into_val(&t.env)));
        assert!(t.sip.try_update(&id, &evil).is_err());
        t.env.mock_auths(&owner_only_auth(&who, &t.sip_id, "cancel", (id,).into_val(&t.env)));
        assert!(t.sip.try_cancel(&id).is_err());
        t.env.mock_auths(&owner_only_auth(&who, &t.sip_id, "pause", (id,).into_val(&t.env)));
        assert!(t.sip.try_pause(&id).is_err());
    }
    assert_eq!(t.sip.plan(&id).terms.amount, 10 * UNIT);
    // The owner's own signature works.
    t.env.mock_auths(&owner_only_auth(&t.owner, &t.sip_id, "update", (id, evil.clone()).into_val(&t.env)));
    t.sip.update(&id, &evil);
    assert_eq!(t.sip.plan(&id).terms.amount, 400 * UNIT);
}

#[test]
fn create_needs_the_owner_signature() {
    let t = T::new();
    let terms = t.terms(10 * UNIT);
    let stranger = Address::generate(&t.env);
    t.env.mock_auths(&owner_only_auth(&stranger, &t.sip_id, "create", (t.owner.clone(), terms.clone()).into_val(&t.env)));
    assert!(t.sip.try_create(&t.owner, &terms).is_err());
}

// ----- terms validation ----------------------------------------------------------------

#[test]
fn bad_terms_refused() {
    let t = T::new();
    let ok = t.terms(10 * UNIT);
    let cases: [(fn(&mut Terms, &T), Error); 9] = [
        (|x, _| x.max_slippage_bps = 301, Error::SlippageTooHigh),
        (|x, _| x.period_secs = 2_592_000, Error::BadPeriod), // "monthly" (30 days) is not offered
        (|x, _| x.period_secs = 86_400, Error::BadPeriod),
        (|x, _| x.amount = 0, Error::BadAmount),
        (|x, t| x.asset = t.unlisted.clone(), Error::AssetNotListed),
        (|x, _| x.end_at = x.start_at, Error::BadDates),
        (|x, _| x.max_price = Some(0), Error::BadMaxPrice),
        (|x, _| {
            x.step_up_bps = 1_000;
            x.max_amount = x.amount - 1;
        }, Error::BadStepUp),
        (|x, _| {
            x.step_up_bps = 5_001;
            x.max_amount = x.amount * 2;
        }, Error::BadStepUp),
    ];
    for (f, want) in cases {
        let mut x = ok.clone();
        f(&mut x, &t);
        assert_eq!(t.sip.try_create(&t.owner, &x), Err(Ok(ce(want))));
    }
    for p in PERIODS {
        let mut x = ok.clone();
        x.period_secs = p;
        assert!(t.sip.try_create(&t.owner, &x).is_ok());
    }
    let mut x = ok.clone();
    x.max_slippage_bps = 300;
    assert!(t.sip.try_create(&t.owner, &x).is_ok());
}

#[test]
fn constructor_refuses_one_feed_twice() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let base = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let asset = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let fa = env.register(MockPriceFeed, (Address::generate(&env), FeedAsset::Other(Symbol::new(&env, "USD")), FEED_DEC));
    let venue = env.register(MockVenue, (admin,));
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(Sip, (venue.clone(), base.clone(), fa.clone(), fa.clone(), vec![&env, asset.clone()]));
    }));
    assert!(r.is_err());
}

// ----- allowance and balance -----------------------------------------------------------

#[test]
fn low_allowance_or_balance_skips_with_a_reason() {
    let t = T::new();
    let id = t.create(&t.terms(600 * UNIT)); // allowance is 500
    assert_eq!(t.reason(id), Error::AllowanceTooLow as u32);
    assert_eq!(t.execute_strict(id), Err(Error::AllowanceTooLow));
    token::Client::new(&t.env, &t.base).approve(&t.owner, &t.sip_id, &(5_000 * UNIT), &10_000);
    let id2 = t.create(&t.terms(2_000 * UNIT)); // balance is 1000
    assert_eq!(t.reason(id2), Error::BalanceTooLow as u32);
    // An expired allowance reads as zero.
    t.env.ledger().set_sequence_number(10_001);
    assert_eq!(t.reason(id), Error::AllowanceTooLow as u32);
}

#[test]
fn allowance_is_spent_exactly() {
    let t = T::new();
    let id = t.create(&t.terms(100 * UNIT));
    t.execute_strict(id).unwrap();
    assert_eq!(token::Client::new(&t.env, &t.base).allowance(&t.owner, &t.sip_id), 400 * UNIT);
}

// ----- rounding, tiny amounts, max price, step-up --------------------------------------

#[test]
fn min_out_rounds_up() {
    let env = Env::default();
    let p = |whole: i128| whole * 1_000_000_000_000_000_000; // 18 decimals
    assert_eq!(min_out_for(&env, 100 * UNIT, p(2), 100, None, 7, 7), 495_000_000);
    // 100 / 7 * 0.99 = 14.142857142857... -> 141428572 units, rounded up
    assert_eq!(min_out_for(&env, 100 * UNIT, p(7), 100, None, 7, 7), 141_428_572);
    // Exact results are not bumped.
    assert_eq!(min_out_for(&env, 100 * UNIT, p(4), 0, None, 7, 7), 25 * UNIT);
    // Different decimals: asset with 2 decimals.
    assert_eq!(min_out_for(&env, 100 * UNIT, p(3), 0, None, 7, 2), 3_334);
}

#[test]
fn tiny_amounts_never_round_min_out_to_zero() {
    let env = Env::default();
    let p2 = 2 * 1_000_000_000_000_000_000;
    assert_eq!(min_out_for(&env, 1, p2, 100, None, 7, 7), 1);
    assert_eq!(min_out_for(&env, 2, p2, 300, None, 7, 7), 1);
    // On chain: 1 unit of tUSDC buys 0 units at 2.0, so the run is refused rather than paying for nothing.
    let t = T::new();
    let id = t.create(&t.terms(1));
    assert_eq!(t.sip.quote(&id).min_out, 1);
    // The honest venue refuses inside its own minimum check (its error code, not ours).
    assert!(t.sip.try_execute(&id).is_err());
    assert_eq!(t.bal(&t.base, &t.owner), 1_000 * UNIT);
    // 2 units buy 1 unit: allowed.
    let id2 = t.create(&t.terms(2));
    assert_eq!(t.execute_strict(id2), Ok((2, 1)));
}

#[test]
fn max_price_raises_min_out_and_refuses_above_it() {
    let t = T::new();
    let mut terms = t.terms(100 * UNIT);
    terms.max_price = Some(20_200_000); // 2.02 tUSDC
    let id = t.create(&terms);
    let q = t.sip.quote(&id);
    // Slippage alone allows 49.5; 100 / 2.02 = 49.50495... rounded up.
    assert_eq!(q.min_out, 495_049_505);
    assert!(t.execute_strict(id).is_ok());

    terms.max_price = Some(19_900_000); // 1.99, below both feeds
    let id2 = t.create(&terms);
    assert_eq!(t.reason(id2), Error::PriceAboveLimit as u32);
    assert_eq!(t.execute_strict(id2), Err(Error::PriceAboveLimit));

    // Feeds at 2.0 but the venue really charges 2.03 per asset: max_price 2.02 refuses it.
    terms.max_price = Some(20_200_000);
    terms.max_slippage_bps = 300;
    let id3 = t.create(&terms);
    t.venue.set_mode(&Mode { rate_num: 100, rate_den: 203, deliver_bps: 10_000, claim_bps: 10_000 });
    assert!(t.execute_strict(id3).is_err());
    assert_eq!(t.bal(&t.base, &t.owner), 900 * UNIT);
}

#[test]
fn step_up_stops_at_its_ceiling() {
    let env = Env::default();
    let addr = Address::generate(&env);
    let terms = Terms {
        asset: addr,
        amount: 100,
        period_secs: WEEK,
        start_at: 0,
        end_at: 100 * YEAR_SECS,
        max_slippage_bps: 100,
        max_price: None,
        step_up_bps: 1_000,
        max_amount: 125,
    };
    assert_eq!(stepped_amount(&terms, 0), 100);
    assert_eq!(stepped_amount(&terms, YEAR_SECS - 1), 100);
    assert_eq!(stepped_amount(&terms, YEAR_SECS), 110);
    assert_eq!(stepped_amount(&terms, 2 * YEAR_SECS), 121);
    assert_eq!(stepped_amount(&terms, 3 * YEAR_SECS), 125); // 133.1 capped
    assert_eq!(stepped_amount(&terms, 90 * YEAR_SECS), 125);
    let mut none = terms.clone();
    none.step_up_bps = 0;
    none.max_amount = 0;
    assert_eq!(stepped_amount(&none, 10 * YEAR_SECS), 100);
    // Ceiling equal to the amount: never grows.
    let mut flat = terms.clone();
    flat.max_amount = 100;
    assert_eq!(stepped_amount(&flat, 5 * YEAR_SECS), 100);
}

#[test]
fn step_up_applies_on_chain() {
    let t = T::new();
    let mut terms = t.terms(10 * UNIT);
    terms.start_at = t.now() - 2 * YEAR_SECS - WEEK; // this period starts two full years in
    terms.step_up_bps = 1_000;
    terms.max_amount = 12 * UNIT;
    let id = t.create(&terms);
    let q = t.sip.quote(&id);
    assert_eq!(q.amount, 12 * UNIT); // 12.1 capped at 12
    let (spent, _) = t.execute_strict(id).unwrap();
    assert_eq!(spent, 12 * UNIT);
}

#[test]
fn strict_mode_really_enforces_auth() {
    // execute_strict relies on set_auths(&[]) enforcing auth; an owner-only call must fail under it.
    let t = T::new();
    let id = t.create(&t.terms(10 * UNIT));
    t.env.set_auths(&[]);
    assert!(t.sip.try_pause(&id).is_err());
    assert!(t.sip.try_execute(&id).is_ok());
}

#[path = "attack.rs"]
mod attack;
