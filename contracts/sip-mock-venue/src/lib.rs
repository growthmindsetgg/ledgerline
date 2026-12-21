//! TEST ONLY. A swap venue with the two Soroswap router functions the SIP contract calls
//! (`router_pair_for`, `swap_exact_tokens_for_tokens`) and the same auth behaviour: the
//! `to` address must authorize, pays `amount_in` from itself, and receives the output.
//!
//! Its admin sets a fixed rate and can make it lie: deliver only `deliver_bps` of the
//! output while reporting `claim_bps` of it. The SIP contract must refuse such a run by
//! measuring what really arrived. Never used for a real buy: the live SIP contract is
//! fixed to the Soroswap router at deployment.
#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, panic_with_error, token, vec, Address, Env, Vec};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// Same code meaning as Soroswap's InsufficientOutputAmount: the claimed output is below `amount_out_min`.
    InsufficientOutputAmount = 1,
    BadPath = 2,
    DeadlinePassed = 3,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Mode {
    /// Output units per input unit = rate_num / rate_den.
    pub rate_num: i128,
    pub rate_den: i128,
    /// Share of the computed output actually sent, in basis points (10000 = honest).
    pub deliver_bps: u32,
    /// Share of the computed output reported back to the caller, in basis points.
    pub claim_bps: u32,
}

#[contracttype]
enum DataKey {
    Admin,
    Mode,
}

#[contract]
pub struct MockVenue;

#[contractimpl]
impl MockVenue {
    pub fn __constructor(env: Env, admin: Address) {
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Mode, &Mode { rate_num: 1, rate_den: 1, deliver_bps: 10_000, claim_bps: 10_000 });
    }

    pub fn set_mode(env: Env, mode: Mode) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();
        env.storage().instance().set(&DataKey::Mode, &mode);
        env.storage().instance().extend_ttl(518_400, 3_110_400);
    }

    pub fn mode(env: Env) -> Mode {
        env.storage().instance().get(&DataKey::Mode).unwrap()
    }

    /// Input tokens go straight to the venue, like a Soroswap pair.
    pub fn router_pair_for(env: Env, _token_a: Address, _token_b: Address) -> Address {
        env.current_contract_address()
    }

    pub fn swap_exact_tokens_for_tokens(env: Env, amount_in: i128, amount_out_min: i128, path: Vec<Address>, to: Address, deadline: u64) -> Vec<i128> {
        to.require_auth();
        if deadline < env.ledger().timestamp() {
            panic_with_error!(&env, Error::DeadlinePassed);
        }
        if path.len() != 2 {
            panic_with_error!(&env, Error::BadPath);
        }
        let m = Self::mode(env.clone());
        let out = amount_in * m.rate_num / m.rate_den;
        let claimed = out * m.claim_bps as i128 / 10_000;
        if claimed < amount_out_min {
            panic_with_error!(&env, Error::InsufficientOutputAmount);
        }
        let me = env.current_contract_address();
        token::Client::new(&env, &path.get(0).unwrap()).transfer(&to, &me, &amount_in);
        let delivered = out * m.deliver_bps as i128 / 10_000;
        if delivered > 0 {
            token::Client::new(&env, &path.get(1).unwrap()).transfer(&me, &to, &delivered);
        }
        vec![&env, amount_in, claimed]
    }
}
