//! Random attacks on the recurring buys. Two people make, change, skip, pause and cancel plans while anyone
//! runs them, prices jump, feeds break and the exchange lies. The rules are worked out again here from the
//! full list of past buys, and every run must match, with the right reason when it is refused. Then:
//! - at most one buy per period, however the schedule was changed;
//! - never more than the plan's amount, the allowance or the balance, and never below the least amount promised;
//! - only the owner's money moves, only the owner's signature changes a plan;
//! - the contract keeps nothing, and a refused run changes nothing.
extern crate std;

use super::super::*;
use sip_mock_feed::{Asset as FeedAsset, MockPriceFeed, MockPriceFeedClient};
use sip_mock_venue::{Mode, MockVenue, MockVenueClient};
use soroban_sdk::testutils::{Address as _, EnvTestConfig, Ledger};
use soroban_sdk::token::StellarAssetClient;
use std::{collections::BTreeMap, format, vec::Vec as List};

#[path = "../../attack_rng.rs"]
mod rng;
use rng::{steps, Rng, Trace};

const UNIT: i128 = 10_000_000;
const DAY: u64 = 86_400;
const T0: u64 = 1_800_000_000;
/// 1.0 at the feeds' 14 decimals.
const ONE: i128 = 100_000_000_000_000;

/// One plan as its owner wrote it down, with every buy it ever made.
#[derive(Clone, Debug)]
struct Note {
    owner: usize,
    terms: Terms,
    status: Status,
    skip: Option<u64>,
    buys: List<(u64, i128, i128)>,
}

struct World {
    env: Env,
    sip: SipClient<'static>,
    id: Address,
    base: Address,
    assets: [Address; 2],
    feeds: [MockPriceFeedClient<'static>; 2],
    venue: MockVenueClient<'static>,
    people: [Address; 2],
    /// What each feed last said about each asset.
    said: [[Option<(i128, u64)>; 2]; 2],
    fair: [i128; 2],
    /// The exchange: its price against the fair one, what it delivers, what it claims (all in basis points).
    venue_bps: (u32, u32, u32),
    gifts: [i128; 3],
}

impl World {
    fn new() -> World {
        let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();
        env.ledger().set_timestamp(T0);
        env.ledger().set_sequence_number(100);
        let admin = Address::generate(&env);
        let coin = || env.register_stellar_asset_contract_v2(admin.clone()).address();
        let (base, assets) = (coin(), [coin(), coin()]);
        let usd = FeedAsset::Other(Symbol::new(&env, "USD"));
        let feeds = [0, 1].map(|_| MockPriceFeedClient::new(&env, &env.register(MockPriceFeed, (admin.clone(), usd.clone(), 14u32))));
        let venue = MockVenueClient::new(&env, &env.register(MockVenue, (admin.clone(),)));
        let id = env.register(
            Sip,
            (venue.address.clone(), base.clone(), feeds[0].address.clone(), feeds[1].address.clone(), vec![&env, assets[0].clone(), assets[1].clone()]),
        );
        let people = [Address::generate(&env), Address::generate(&env)];
        for p in &people {
            StellarAssetClient::new(&env, &base).mint(p, &(300 * UNIT));
        }
        for a in &assets {
            StellarAssetClient::new(&env, a).mint(&venue.address, &(1_000_000_000 * UNIT));
        }
        World {
            sip: SipClient::new(&env, &id),
            env,
            id,
            base,
            assets,
            feeds,
            venue,
            people,
            said: [[None; 2]; 2],
            fair: [2 * ONE, 90 * ONE],
            venue_bps: (10_000, 10_000, 10_000),
            gifts: [0; 3],
        }
    }

    fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }

    fn say(&mut self, feed: usize, asset: usize, price: i128, at: u64) {
        self.said[feed][asset] = Some((price, at));
        self.feeds[feed].set_price(&FeedAsset::Stellar(self.assets[asset].clone()), &price, &at);
    }

    fn honest_feeds(&mut self) {
        for f in 0..2 {
            for a in 0..2 {
                // The second feed is a little higher, by up to 0.9%.
                let seen = self.fair[a] + if f == 1 { self.fair[a] / 10_000 * (self.now() % 91) as i128 } else { 0 };
                self.say(f, a, seen, self.now());
            }
        }
    }

    fn token(&self, c: usize) -> token::Client<'static> {
        token::Client::new(&self.env, if c == 0 { &self.base } else { &self.assets[c - 1] })
    }

    /// base, asset 0, asset 1 for both people and the contract.
    fn held(&self) -> [[i128; 3]; 3] {
        [&self.people[0], &self.people[1], &self.id].map(|p| [0, 1, 2].map(|c| self.token(c).balance(p)))
    }

    fn big(&self, xs: &[i128]) -> I256 {
        xs.iter().fold(I256::from_i32(&self.env, 1), |n, x| n.mul(&I256::from_i128(&self.env, *x)))
    }

    /// The lower price at 14 decimals, or why there is none.
    fn price(&self, asset: usize) -> Result<i128, Error> {
        let mut seen = [0; 2];
        for f in 0..2 {
            let (p, at) = self.said[f][asset].ok_or(Error::FeedMissing)?;
            if p <= 0 || at > self.now() || p > 100_000_000_000_000_000_000 {
                return Err(if p > 0 && at + 600 < self.now() { Error::FeedStale } else { Error::BadPrice });
            }
            if at + 600 < self.now() {
                return Err(Error::FeedStale);
            }
            seen[f] = p;
        }
        let (lo, hi) = (seen[0].min(seen[1]), seen[0].max(seen[1]));
        if (hi - lo) * 100 > lo {
            return Err(Error::FeedsDisagree);
        }
        Ok(lo)
    }

    /// What a run of this plan must do now: buy for this amount, or be refused for this reason. No reason means
    /// the exchange itself fails or cheats.
    fn expect(&self, n: &Note) -> Result<i128, Option<Error>> {
        let (t, now) = (&n.terms, self.now());
        match n.status {
            Status::Paused => return Err(Some(Error::Paused)),
            Status::Cancelled => return Err(Some(Error::Cancelled)),
            Status::Active => {}
        }
        if now < t.start_at {
            return Err(Some(Error::NotStarted));
        }
        if now >= t.end_at {
            return Err(Some(Error::Ended));
        }
        let period = (now - t.start_at) / t.period_secs;
        // One buy per period, looking at every buy there ever was, under the schedule as it is now.
        if n.buys.iter().any(|b| b.0 >= t.start_at && (b.0 - t.start_at) / t.period_secs >= period) {
            return Err(Some(Error::AlreadyRanThisPeriod));
        }
        if n.skip == Some(period) {
            return Err(Some(Error::SkippedPeriod));
        }
        let a = self.asset(t);
        let price = self.price(a).map_err(Some)?;
        if let Some(most) = t.max_price {
            // 14 decimals against 7.
            if price > most.saturating_mul(ONE / UNIT) {
                return Err(Some(Error::PriceAboveLimit));
            }
        }
        let mut amount = t.amount;
        if t.step_up_bps > 0 {
            for _ in 0..(t.start_at + period * t.period_secs - t.start_at) / (365 * DAY) {
                amount = (amount + amount * t.step_up_bps as i128 / 10_000).min(t.max_amount);
            }
        }
        let owner = &self.people[n.owner];
        if self.token(0).allowance(owner, &self.id) < amount {
            return Err(Some(Error::AllowanceTooLow));
        }
        if self.token(0).balance(owner) < amount {
            return Err(Some(Error::BalanceTooLow));
        }
        // What the exchange will really do, from its own settings.
        let m = self.venue.mode();
        let out = amount * m.rate_num / m.rate_den;
        let least = min_out_for(&self.env, amount, price * 10_000, t.max_slippage_bps, t.max_price, 7, 7);
        if out * m.claim_bps as i128 / 10_000 < least {
            return Err(None);
        }
        if out * (m.deliver_bps as i128) / 10_000 < least {
            return Err(Some(Error::ReceivedTooLittle));
        }
        Ok(amount)
    }

    fn asset(&self, t: &Terms) -> usize {
        (t.asset == self.assets[1]) as usize
    }

    fn set_venue(&mut self, asset: usize) {
        let (rate, deliver_bps, claim_bps) = self.venue_bps;
        self.venue.set_mode(&Mode { rate_num: ONE * rate as i128 / 10_000, rate_den: self.fair[asset], deliver_bps, claim_bps });
    }
}

fn random_terms(w: &World, r: &mut Rng, old: Option<&Terms>) -> Terms {
    let now = w.now();
    let start_at = match r.below(6) {
        0 => now + r.below(20 * DAY),
        1 => now - r.below(900 * DAY),
        2 => r.pick(&[0, now + 1, now - 1]),
        _ => old.map_or(now, |t| t.start_at),
    };
    let amount = if r.one_in(12) { r.amount(100 * UNIT) } else { 1 + r.below(60 * UNIT as u64) as i128 };
    Terms {
        asset: if r.one_in(30) { w.base.clone() } else { r.pick(&w.assets) },
        amount,
        period_secs: if r.one_in(30) { r.pick(&[0, 1, DAY, u64::MAX]) } else { r.pick(&PERIODS) },
        start_at,
        end_at: match r.below(8) {
            0 => start_at + r.below(40 * DAY),
            1 => r.pick(&[now, now + 1, u64::MAX, 0]),
            _ => now + 1 + r.below(900 * DAY),
        },
        max_slippage_bps: if r.one_in(30) { 301 } else { r.pick(&[0, 50, 100, 300]) },
        max_price: if r.one_in(3) { Some(r.amount(w.fair[0] / (ONE / UNIT))) } else { None },
        step_up_bps: r.pick(&[0, 0, 0, 1_000, 5_000, 5_001]),
        max_amount: r.pick(&[0, amount, amount.saturating_mul(3)]),
    }
}

/// The limits in docs/SIP-SPEC.md.
fn terms_ok(w: &World, t: &Terms) -> bool {
    w.assets.contains(&t.asset)
        && t.amount > 0
        && [7 * DAY, 14 * DAY, 28 * DAY].contains(&t.period_secs)
        && t.end_at > t.start_at
        && t.end_at > w.now()
        && t.max_slippage_bps <= 300
        && t.max_price.map_or(true, |p| p > 0)
        && t.step_up_bps <= 5_000
        && (t.step_up_bps == 0 || t.max_amount >= t.amount)
}

fn attack(run: u64) {
    let (seed, mut r) = Rng::for_run(run);
    let mut trace = Trace::new(seed);
    let mut w = World::new();
    let mut notes: BTreeMap<u64, Note> = BTreeMap::new();
    let mut done: BTreeMap<std::string::String, u32> = BTreeMap::new();
    w.honest_feeds();

    for step in 0..steps(600) {
        trace.step = step;
        let who = r.below(2) as usize;
        let me = w.people[who].clone();
        let live: List<u64> = notes.iter().filter(|(_, n)| n.status != Status::Cancelled).map(|(id, _)| *id).collect();
        let id = if live.is_empty() || r.one_in(6) { r.below(notes.len() as u64 + 2) } else { r.pick(&live) };
        let note = notes.get(&id).cloned();
        let choice = r.below(30);
        match choice {
            // ----- the owner's own calls, now and then without a signature -----
            0..=8 => {
                let signed = !r.one_in(8);
                let before = w.held();
                let t = random_terms(&w, &mut r, note.as_ref().map(|n| &n.terms));
                if !signed {
                    w.env.set_auths(&[]);
                }
                let left = |s: &[Status]| note.as_ref().is_some_and(|n| s.contains(&n.status));
                let (name, may, ok) = match choice {
                    0..=2 => {
                        trace.doing = format!("{who} makes a plan: {t:?}");
                        let may = terms_ok(&w, &t) && notes.values().filter(|n| n.owner == who).count() < 50;
                        let got = w.sip.try_create(&me, &t);
                        if let Ok(Ok(new)) = got {
                            assert!(!notes.contains_key(&new), "a plan's number was used again");
                            notes.insert(new, Note { owner: who, terms: t, status: Status::Active, skip: None, buys: List::new() });
                        }
                        ("make", may, got.is_ok())
                    }
                    3..=5 => {
                        trace.doing = format!("plan {id} changes from {note:?} to {t:?}");
                        let may = left(&[Status::Active, Status::Paused]) && terms_ok(&w, &t);
                        let ok = w.sip.try_update(&id, &t).is_ok();
                        if ok {
                            let n = notes.get_mut(&id).unwrap();
                            if (n.terms.start_at, n.terms.period_secs) != (t.start_at, t.period_secs) {
                                n.skip = None;
                            }
                            n.terms = t;
                        }
                        ("change", may, ok)
                    }
                    6 => {
                        trace.doing = format!("plan {id} skips: {note:?}");
                        let ok = w.sip.try_skip_next(&id).is_ok();
                        if ok {
                            let now = w.now();
                            let n = notes.get_mut(&id).unwrap();
                            let t = &n.terms;
                            let at = |x: u64| (x - t.start_at) / t.period_secs;
                            n.skip = Some(if now < t.start_at {
                                0
                            } else if n.buys.iter().any(|b| b.0 >= t.start_at && at(b.0) >= at(now)) {
                                at(now) + 1
                            } else {
                                at(now)
                            });
                        }
                        ("skip", left(&[Status::Active, Status::Paused]), ok)
                    }
                    7 => {
                        let (from, to) = r.pick(&[(Status::Active, Status::Paused), (Status::Paused, Status::Active), (Status::Paused, Status::Active)]);
                        trace.doing = format!("plan {id} to {to:?}: {note:?}");
                        let ok = if to == Status::Paused { w.sip.try_pause(&id).is_ok() } else { w.sip.try_resume(&id).is_ok() };
                        if ok {
                            notes.get_mut(&id).unwrap().status = to;
                        }
                        ("pause or resume", left(&[from]), ok)
                    }
                    _ => {
                        if !r.one_in(3) {
                            w.env.mock_all_auths();
                            continue;
                        }
                        trace.doing = format!("plan {id} is cancelled: {note:?}");
                        let ok = w.sip.try_cancel(&id).is_ok();
                        if ok {
                            notes.get_mut(&id).unwrap().status = Status::Cancelled;
                        }
                        ("cancel", left(&[Status::Active, Status::Paused]), ok)
                    }
                };
                if ok {
                    let owner = &w.people[notes.get(&id).filter(|_| name != "make").map_or(who, |n| n.owner)];
                    let auths = w.env.auths();
                    assert!(auths.len() == 1 && auths[0].0 == *owner, "signed by {auths:?}");
                    *done.entry(name.into()).or_insert(0) += 1;
                }
                w.env.mock_all_auths();
                assert_eq!(ok, may && signed, "{name}, signed: {signed}");
                assert_eq!(w.held(), before, "{name} moved money");
            }
            // ----- anyone runs a plan, with nobody's signature -----
            9..=20 => {
                let Some(n) = note else { continue };
                w.set_venue(w.asset(&n.terms));
                trace.doing = format!("plan {id} runs at {}: {n:?}", w.now());
                let want = w.expect(&n);
                let quote = w.sip.quote(&id);
                let before = w.held();
                let plan = w.sip.plan(&id);
                let limit = w.token(0).allowance(&w.people[n.owner], &w.id);
                w.env.set_auths(&[]);
                let got = w.sip.try_execute(&id);
                w.env.mock_all_auths();
                let after = w.held();
                match (&want, &got) {
                    (Ok(amount), Ok(Ok((spent, bought)))) => {
                        assert!(quote.ok && quote.amount == *amount, "{quote:?}");
                        assert_eq!(spent, amount);
                        let a = w.asset(&n.terms);
                        let mut fair = before;
                        fair[n.owner][0] -= amount;
                        fair[n.owner][a + 1] += bought;
                        assert_eq!(after, fair, "somebody else's money moved");
                        assert_eq!(w.token(0).allowance(&w.people[n.owner], &w.id), limit - amount);
                        // bought * price >= amount * (1 - slippage), exactly.
                        let slip = 10_000 - n.terms.max_slippage_bps as i128;
                        assert!(w.big(&[*bought, w.price(a).unwrap(), 10_000]) >= w.big(&[*amount, ONE, slip]), "bought too little");
                        assert!(*bought >= quote.min_out);
                        if let Some(most) = n.terms.max_price {
                            assert!(w.big(&[*amount, UNIT]) <= w.big(&[*bought, most]), "paid more than the highest price");
                        }
                        notes.get_mut(&id).unwrap().buys.push((w.now(), *amount, *bought));
                        *done.entry("buy".into()).or_insert(0) += 1;
                        assert_eq!(w.sip.try_execute(&id).err().unwrap().unwrap(), Error::AlreadyRanThisPeriod.into(), "bought twice");
                    }
                    (Err(why), Err(e)) => {
                        assert_eq!(after, before, "a refused run moved money");
                        assert_eq!(w.sip.plan(&id), plan, "a refused run changed the plan");
                        if let Some(why) = why {
                            assert_eq!(*e, Ok((*why).into()), "refused for another reason than {why:?}");
                            // The quote says why beforehand, except for what only the exchange knows.
                            if *why != Error::ReceivedTooLittle {
                                assert_eq!((quote.ok, quote.reason), (false, *why as u32));
                            }
                        }
                        *done.entry(why.map_or("cheated".into(), |y| format!("{y:?}"))).or_insert(0) += 1;
                    }
                    _ => panic!("the rules say {want:?}, the contract {got:?}"),
                }
            }
            // ----- the world -----
            21 | 22 => {
                let secs = r.pick(&[1, 300, 600, 601, DAY, 7 * DAY - 1, 7 * DAY, 7 * DAY + 1, 15 * DAY, 60 * DAY]);
                trace.doing = format!("{secs} seconds pass");
                w.env.ledger().set_timestamp(w.now() + secs);
                if !r.one_in(5) {
                    w.honest_feeds();
                }
            }
            23 | 24 => {
                trace.doing = "prices move, all is well".into();
                for i in 0..2 {
                    w.fair[i] = (w.fair[i] / 100 * r.pick(&[97, 99, 101, 104, 60, 160, 10, 900])).clamp(ONE / 10_000, 50_000 * ONE);
                }
                w.venue_bps = (10_000, 10_000, 10_000);
                w.honest_feeds();
            }
            25 => {
                let (f, a) = (r.below(2) as usize, r.below(2) as usize);
                let (good, now) = (w.fair[a], w.now());
                let (price, at) = r.pick(&[
                    (0, now),
                    (-good, now),
                    (good, now - 600),
                    (good, now - 601),
                    (good * 100, now),
                    (good / 100, now),
                    (good + good / 100, now),
                    (good + good / 100 + 1, now),
                    (i128::MAX, now),
                ]);
                trace.doing = format!("feed {f} says {price} at {at}");
                w.say(f, a, price, at);
            }
            26 => {
                // A thin pool, or an exchange that pays less than it says.
                w.venue_bps = r.pick(&[(9_950, 10_000, 10_000), (9_600, 10_000, 10_000), (10_000, 9_000, 10_000), (10_000, 0, 10_000), (10_500, 9_990, 9_990), (10_000, 10_000, 9_000)]);
                trace.doing = format!("the exchange changes to {:?}", w.venue_bps);
            }
            27 => {
                let c = r.below(3) as usize;
                let amount = w.token(c).balance(&me) / 40;
                trace.doing = format!("{who} sends {amount} of coin {c} to the contract");
                w.token(c).transfer(&me, &w.id, &amount);
                w.gifts[c] += amount;
            }
            _ => {
                let spend = r.below(300 * UNIT as u64) as i128;
                trace.doing = format!("{who} allows {spend} and gets paid");
                w.token(0).approve(&me, &w.id, &spend, &(w.env.ledger().sequence() + 1_000));
                if r.one_in(4) {
                    StellarAssetClient::new(&w.env, &w.base).mint(&me, &(100 * UNIT));
                }
            }
        }
        assert_eq!(w.held()[2], w.gifts, "the contract kept something");
        if let Some(n) = notes.get(&id) {
            let p = w.sip.plan(&id);
            assert_eq!((&p.owner, &p.terms, p.status, p.skip_period), (&w.people[n.owner], &n.terms, n.status, n.skip));
            let sums = n.buys.iter().fold((0, 0), |s, b| (s.0 + b.1, s.1 + b.2));
            assert_eq!((p.runs as usize, p.total_in, p.total_out), (n.buys.len(), sums.0, sums.1));
        }
    }
    std::println!("seed {seed}: {done:?}");
    for name in ["make", "change", "skip", "pause or resume", "buy"] {
        assert!(done.contains_key(name), "no {name} ever went through");
    }
}

macro_rules! runs {
    ($($name:ident: $run:expr),*) => { $(#[test] fn $name() { attack($run) })* };
}
// Separate tests, so they run side by side.
runs!(attack_1: 1, attack_2: 2, attack_3: 3, attack_4: 4, attack_5: 5, attack_6: 6, attack_7: 7, attack_8: 8);

/// A plan may name an amount too large to calculate with. That must stay its owner's problem: nothing of theirs or
/// anyone else's moves, other plans keep running, and the owner can still change or cancel it.
#[test]
fn an_absurd_amount_hurts_only_its_own_plan() {
    let mut w = World::new();
    w.honest_feeds();
    w.set_venue(0);
    let sane = Terms {
        asset: w.assets[0].clone(),
        amount: 10 * UNIT,
        period_secs: 7 * DAY,
        start_at: T0,
        end_at: T0 + 100 * DAY,
        max_slippage_bps: 100,
        max_price: None,
        step_up_bps: 0,
        max_amount: 0,
    };
    let good = w.sip.create(&w.people[0], &sane);
    let huge = w.sip.create(&w.people[1], &Terms { amount: i128::MAX, ..sane.clone() });
    let growing = w.sip.create(&w.people[1], &Terms { amount: i128::MAX / 2, max_amount: i128::MAX, step_up_bps: 5_000, start_at: T0 - 800 * DAY, ..sane.clone() });
    w.token(0).approve(&w.people[0], &w.id, &(100 * UNIT), &1_000);
    let before = w.held();
    for id in [huge, growing] {
        std::println!("plan {id}: quote {:?}", w.sip.try_quote(&id).map_err(|_| "fails"));
        assert!(w.sip.try_execute(&id).is_err());
        assert_eq!(w.held(), before);
    }
    w.sip.execute(&good);
    w.sip.update(&huge, &sane);
    assert!(w.sip.try_quote(&huge).is_ok());
    w.sip.cancel(&growing);
}
