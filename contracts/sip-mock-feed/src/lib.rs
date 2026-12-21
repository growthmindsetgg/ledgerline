//! TEST ONLY. A SEP-40 price feed whose prices are written by a single updater key.
//!
//! Ledgerline deploys two of these, with separate updater keys, as the "two independent
//! feeds" the SIP contract needs on testnet. Their prices are **simulated**: a keeper moves
//! them a little around a base price. They implement the SEP-40 read interface
//! (`lastprice`, `decimals`, `base`, `resolution`, `assets`, `last_timestamp`), so a real
//! feed such as Reflector can replace them in a new SIP deployment.
//!
//! The updater can write a price with an earlier timestamp. That is what makes the
//! "one feed stopped updating" test possible without waiting ten minutes, and it gives
//! the updater no power it does not already have: whoever writes a feed decides its prices.
#![no_std]

use soroban_sdk::{contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address, Env, Symbol, Vec};

/// SEP-40 asset identifier.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// SEP-40 price record.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// A price timestamp later than the ledger's time.
    FutureTimestamp = 1,
    /// The asset and price lists differ in length.
    LengthMismatch = 2,
    /// Decimals above 18 are not supported.
    BadDecimals = 3,
}

#[contracttype]
enum DataKey {
    Updater,
    Base,
    Decimals,
    Assets,
    Price(Asset),
    LastTimestamp,
}

#[contractevent(topics = ["price"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceSet {
    #[topic]
    pub asset: Asset,
    pub price: i128,
    pub timestamp: u64,
}

const TTL_THRESHOLD: u32 = 518_400; // ~30 days
const TTL_EXTEND_TO: u32 = 3_110_400; // ~180 days

#[contract]
pub struct MockPriceFeed;

#[contractimpl]
impl MockPriceFeed {
    pub fn __constructor(env: Env, updater: Address, base: Asset, decimals: u32) {
        if decimals > 18 {
            panic_with_error!(&env, Error::BadDecimals);
        }
        let s = env.storage().instance();
        s.set(&DataKey::Updater, &updater);
        s.set(&DataKey::Base, &base);
        s.set(&DataKey::Decimals, &decimals);
        s.set(&DataKey::Assets, &Vec::<Asset>::new(&env));
        s.set(&DataKey::LastTimestamp, &0u64);
    }

    /// Write one price. Signed by the updater. `timestamp` may be in the past, never in the future.
    pub fn set_price(env: Env, asset: Asset, price: i128, timestamp: u64) {
        Self::updater(env.clone()).require_auth();
        Self::write(&env, asset, price, timestamp);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Write several prices with one timestamp (one transaction per keeper tick).
    pub fn set_prices(env: Env, assets: Vec<Asset>, prices: Vec<i128>, timestamp: u64) {
        Self::updater(env.clone()).require_auth();
        if assets.len() != prices.len() {
            panic_with_error!(&env, Error::LengthMismatch);
        }
        for (a, p) in assets.iter().zip(prices.iter()) {
            Self::write(&env, a, p, timestamp);
        }
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    fn write(env: &Env, asset: Asset, price: i128, timestamp: u64) {
        if timestamp > env.ledger().timestamp() {
            panic_with_error!(env, Error::FutureTimestamp);
        }
        let s = env.storage().instance();
        let mut assets: Vec<Asset> = s.get(&DataKey::Assets).unwrap();
        if !assets.contains(&asset) {
            assets.push_back(asset.clone());
            s.set(&DataKey::Assets, &assets);
        }
        let key = DataKey::Price(asset.clone());
        env.storage().persistent().set(&key, &PriceData { price, timestamp });
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        let last: u64 = s.get(&DataKey::LastTimestamp).unwrap_or(0);
        if timestamp > last {
            s.set(&DataKey::LastTimestamp, &timestamp);
        }
        PriceSet { asset, price, timestamp }.publish(env);
    }

    // ----- SEP-40 reads -----------------------------------------------------------

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        env.storage().persistent().get(&DataKey::Price(asset))
    }

    pub fn decimals(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Decimals).unwrap()
    }

    pub fn base(env: Env) -> Asset {
        env.storage().instance().get(&DataKey::Base).unwrap()
    }

    pub fn assets(env: Env) -> Vec<Asset> {
        env.storage().instance().get(&DataKey::Assets).unwrap()
    }

    /// Seconds between updates the keeper aims for.
    pub fn resolution(_env: Env) -> u32 {
        60
    }

    pub fn last_timestamp(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::LastTimestamp).unwrap_or(0)
    }

    pub fn updater(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Updater).unwrap()
    }
}

#[cfg(test)]
mod test {
    extern crate std;
    use super::*;
    use soroban_sdk::testutils::{Address as _, Ledger};
    use soroban_sdk::vec;

    #[test]
    fn updater_sets_and_anyone_reads() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000);
        let updater = Address::generate(&env);
        let base = Asset::Other(Symbol::new(&env, "USD"));
        let id = env.register(MockPriceFeed, (updater.clone(), base.clone(), 14u32));
        let c = MockPriceFeedClient::new(&env, &id);
        let gold = Asset::Stellar(Address::generate(&env));
        assert_eq!(c.lastprice(&gold), None);
        c.set_price(&gold, &5, &990);
        assert_eq!(c.lastprice(&gold), Some(PriceData { price: 5, timestamp: 990 }));
        assert_eq!(c.decimals(), 14);
        assert_eq!(c.base(), base);
        assert_eq!(c.last_timestamp(), 990);
        let other = Asset::Stellar(Address::generate(&env));
        c.set_prices(&vec![&env, gold.clone(), other.clone()], &vec![&env, 7, 9], &1_000);
        assert_eq!(c.lastprice(&other).unwrap().price, 9);
        assert_eq!(c.assets().len(), 2);
    }

    #[test]
    fn future_timestamp_refused() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000);
        let id = env.register(MockPriceFeed, (Address::generate(&env), Asset::Other(Symbol::new(&env, "USD")), 14u32));
        let c = MockPriceFeedClient::new(&env, &id);
        let gold = Asset::Stellar(Address::generate(&env));
        assert_eq!(c.try_set_price(&gold, &5, &1_001), Err(Ok(soroban_sdk::Error::from_contract_error(Error::FutureTimestamp as u32))));
    }

    #[test]
    fn only_updater_can_write() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000);
        let id = env.register(MockPriceFeed, (Address::generate(&env), Asset::Other(Symbol::new(&env, "USD")), 14u32));
        let c = MockPriceFeedClient::new(&env, &id);
        let gold = Asset::Stellar(Address::generate(&env));
        assert!(c.try_set_price(&gold, &5, &1_000).is_err());
    }
}
