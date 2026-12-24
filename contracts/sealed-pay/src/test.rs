extern crate std;

use soroban_sdk::{
    contract, contractimpl, symbol_short, testutils::Address as _, xdr::ToXdr, Address, Bytes,
    BytesN, Env,
};
use stellar_confidential::{SpenderTransferData, SpenderTransferPayload};
use stellar_contract_utils::crypto::grumpkin::Grumpkin;

use crate::{
    blinding::{mul_h, TABLE},
    Error, SealedPay, SealedPayClient, Status,
};

#[path = "vectors.rs"]
mod vectors;
use vectors::*;

/// Stands in for the confidential token: records who was paid. The real token,
/// with real proofs, is exercised on testnet by `scripts/sealed-pay.ts`.
#[contract]
struct MockToken;

#[contractimpl]
impl MockToken {
    pub fn confidential_transfer_from(
        e: Env,
        spender: Address,
        from: Address,
        to: Address,
        _data: Bytes,
    ) {
        spender.require_auth();
        let n: u32 = Self::payments(e.clone());
        e.storage().instance().set(&symbol_short!("n"), &(n + 1));
        e.storage()
            .instance()
            .set(&symbol_short!("last"), &(from, to));
    }
    pub fn payments(e: Env) -> u32 {
        e.storage().instance().get(&symbol_short!("n")).unwrap_or(0)
    }
    pub fn last(e: Env) -> (Address, Address) {
        e.storage().instance().get(&symbol_short!("last")).unwrap()
    }
}

struct World<'a> {
    e: Env,
    pay: SealedPayClient<'a>,
    token: MockTokenClient<'a>,
    owner: Address,
    manager: Address,
    ana: Address,
    id: BytesN<32>,
    sealed: BytesN<64>,
}

fn world<'a>() -> World<'a> {
    let e = Env::default();
    e.cost_estimate().budget().reset_unlimited();
    e.mock_all_auths();
    let (owner, manager, ana) = (
        Address::generate(&e),
        Address::generate(&e),
        Address::generate(&e),
    );
    let token = MockTokenClient::new(&e, &e.register(MockToken, ()));
    let pay = SealedPayClient::new(&e, &e.register(SealedPay, (&owner, &token.address)));
    pay.set_approver(&manager, &true);
    let id = BytesN::from_array(&e, &[7; 32]);
    let sealed = BytesN::from_array(&e, &CLAIM);
    World {
        e,
        pay,
        token,
        owner,
        manager,
        ana,
        id,
        sealed,
    }
}

fn transfer(e: &Env, c_transfer: &[u8; 64]) -> Bytes {
    let (f, p) = (
        BytesN::from_array(e, &[0; 32]),
        BytesN::from_array(e, &[0; 64]),
    );
    SpenderTransferData {
        payload: SpenderTransferPayload {
            c_a_new: p.clone(),
            c_transfer: BytesN::from_array(e, c_transfer),
            r_e_point: p,
            v_tilde: f.clone(),
            a_tilde_new: f.clone(),
            sigma_a_new: f.clone(),
            v_tilde_aud_r: f.clone(),
            r_tilde_aud_r: f.clone(),
            v_tilde_aud_s: f.clone(),
            a_tilde_aud_s: f.clone(),
            r_tilde_aud_s: f,
        },
        proof: Bytes::new(e),
    }
    .to_xdr(e)
}

macro_rules! refused {
    ($call:expr, $error:expr) => {
        assert_eq!($call.err().unwrap().unwrap(), $error.into())
    };
}

#[test]
fn table_is_built_from_h() {
    let e = Env::default();
    e.cost_estimate().budget().reset_unlimited();
    let pt = |i: usize| BytesN::from_array(&e, &TABLE[i - 1]);
    for row in 0..3 {
        // 2^64 * base = the next row's base.
        let half = Grumpkin::mul(&e, &pt(1 << row), 1 << 63);
        assert_eq!(Grumpkin::add(&e, &half, &half), pt(1 << (row + 1)));
    }
    for i in 1..16usize {
        let low = i.isolate_lowest_one();
        if i != low {
            assert_eq!(Grumpkin::add(&e, &pt(low), &pt(i - low)), pt(i));
        }
    }
}

#[test]
fn mul_h_matches_the_library_and_the_sdk() {
    let e = Env::default();
    e.cost_estimate().budget().reset_unlimited();
    let h = BytesN::from_array(&e, &TABLE[0]);
    for k in [0u128, 1, 2, 3, u64::MAX as u128, 1 << 64, u128::MAX] {
        let mut s = [0u8; 32];
        s[16..].copy_from_slice(&k.to_be_bytes());
        assert_eq!(
            mul_h(&e, &BytesN::from_array(&e, &s)),
            Grumpkin::mul(&e, &h, k)
        );
    }
    for (s, p) in [(S1, P1), (S2, P2)] {
        assert_eq!(
            mul_h(&e, &BytesN::from_array(&e, &s)),
            BytesN::from_array(&e, &p)
        );
    }
}

#[test]
fn pays_an_approved_claim_once() {
    let w = world();
    let (delta, data) = (BytesN::from_array(&w.e, &DELTA), transfer(&w.e, &TRANSFER));
    w.pay.request(&w.id, &w.ana, &w.sealed);
    refused!(w.pay.try_pay(&w.id, &delta, &data), Error::WrongStatus);
    w.pay.approve(&w.manager, &w.id, &w.sealed);
    w.pay.pay(&w.id, &delta, &data);
    assert_eq!(w.pay.claim(&w.id).status, Status::Paid);
    assert_eq!(w.token.last(), (w.owner.clone(), w.ana.clone()));
    refused!(w.pay.try_pay(&w.id, &delta, &data), Error::WrongStatus);
    refused!(w.pay.try_reject(&w.manager, &w.id), Error::WrongStatus);
    assert_eq!(w.token.payments(), 1);
}

#[test]
fn refuses_any_other_amount() {
    let w = world();
    w.pay.request(&w.id, &w.ana, &w.sealed);
    w.pay.approve(&w.manager, &w.id, &w.sealed);
    let delta = BytesN::from_array(&w.e, &DELTA);
    refused!(
        w.pay
            .try_pay(&w.id, &delta, &transfer(&w.e, &TRANSFER_PLUS_ONE)),
        Error::AmountMismatch
    );
    let wrong = BytesN::from_array(&w.e, &S1);
    refused!(
        w.pay.try_pay(&w.id, &wrong, &transfer(&w.e, &TRANSFER)),
        Error::AmountMismatch
    );
    // Well-formed XDR of another type is our error; corrupt bytes are refused by the host itself.
    refused!(
        w.pay.try_pay(&w.id, &delta, &7u32.to_xdr(&w.e)),
        Error::InvalidData
    );
    assert!(w
        .pay
        .try_pay(&w.id, &delta, &Bytes::from_array(&w.e, &[1, 2]))
        .is_err());
    assert_eq!(w.token.payments(), 0);
    assert_eq!(w.pay.claim(&w.id).status, Status::Approved);
}

#[test]
fn approval_rules() {
    let w = world();
    w.pay.request(&w.id, &w.ana, &w.sealed);
    refused!(
        w.pay.try_approve(&w.ana, &w.id, &w.sealed),
        Error::NotApprover
    );
    w.pay.set_approver(&w.ana, &true);
    refused!(
        w.pay.try_approve(&w.ana, &w.id, &w.sealed),
        Error::SelfApproval
    );
    let other = BytesN::from_array(&w.e, &TRANSFER);
    refused!(
        w.pay.try_approve(&w.manager, &w.id, &other),
        Error::CommitmentChanged
    );
    w.pay.set_approver(&w.manager, &false);
    refused!(
        w.pay.try_approve(&w.manager, &w.id, &w.sealed),
        Error::NotApprover
    );
    let missing = BytesN::from_array(&w.e, &[9; 32]);
    refused!(w.pay.try_reject(&w.ana, &missing), Error::ClaimNotFound);
}

#[test]
fn a_receipt_is_claimed_once_even_after_rejection() {
    let w = world();
    w.pay.request(&w.id, &w.ana, &w.sealed);
    w.pay.approve(&w.manager, &w.id, &w.sealed);
    w.pay.reject(&w.manager, &w.id);
    refused!(
        w.pay.try_pay(
            &w.id,
            &BytesN::from_array(&w.e, &DELTA),
            &transfer(&w.e, &TRANSFER)
        ),
        Error::WrongStatus
    );
    refused!(
        w.pay.try_request(&w.id, &w.ana, &w.sealed),
        Error::ClaimExists
    );
}

#[test]
fn refuses_a_sealed_amount_off_the_curve() {
    let w = world();
    let bad = BytesN::from_array(&w.e, &[1; 64]);
    refused!(
        w.pay.try_request(&w.id, &w.ana, &bad),
        Error::InvalidCommitment
    );
    let zero = BytesN::from_array(&w.e, &[0; 64]);
    refused!(
        w.pay.try_request(&w.id, &w.ana, &zero),
        Error::InvalidCommitment
    );
}

#[test]
fn every_step_needs_the_right_signature() {
    let w = world();
    w.pay.request(&w.id, &w.ana, &w.sealed);
    w.e.set_auths(&[]);
    let id2 = BytesN::from_array(&w.e, &[8; 32]);
    assert!(w.pay.try_request(&id2, &w.ana, &w.sealed).is_err());
    assert!(w.pay.try_approve(&w.manager, &w.id, &w.sealed).is_err());
    assert!(w.pay.try_reject(&w.manager, &w.id).is_err());
    assert!(w.pay.try_set_approver(&w.ana, &true).is_err());
    assert!(w.pay.try_register(&1, &Bytes::new(&w.e)).is_err());
    assert_eq!(w.pay.claim(&w.id).status, Status::Requested);
}

#[path = "attack.rs"]
mod attack;
