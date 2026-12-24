extern crate std;

use soroban_sdk::{
    contract, contractimpl, symbol_short, testutils::Address as _, xdr::ToXdr, Address, Bytes,
    BytesN, Env,
};
use stellar_confidential::{SpenderTransferData, SpenderTransferPayload};
use stellar_contract_utils::crypto::grumpkin::Grumpkin;

use crate::{
    blinding::{mul_h, TABLE},
    payee_tag, Error, SealedPay, SealedPayClient, Status, TAG,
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

/// An id `payee` may use: their tag, then `n`.
fn claim_id(e: &Env, payee: &Address, n: u8) -> BytesN<32> {
    let mut id = [n; 32];
    id[..TAG].copy_from_slice(&payee_tag(e, payee));
    BytesN::from_array(e, &id)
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
    let id = claim_id(&e, &ana, 7);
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
fn removing_an_approver_cancels_their_unpaid_approvals() {
    let w = world();
    let (delta, data) = (BytesN::from_array(&w.e, &DELTA), transfer(&w.e, &TRANSFER));
    let second = Address::generate(&w.e);
    w.pay.set_approver(&second, &true);
    w.pay.request(&w.id, &w.ana, &w.sealed);
    w.pay.approve(&w.manager, &w.id, &w.sealed);

    w.pay.set_approver(&w.manager, &false);
    let claim = w.pay.claim(&w.id);
    assert_eq!((claim.status, claim.approved_by), (Status::Requested, None));
    refused!(w.pay.try_pay(&w.id, &delta, &data), Error::WrongStatus);

    // Being an approver again later does not bring the old approval back.
    w.pay.set_approver(&w.manager, &true);
    refused!(w.pay.try_pay(&w.id, &delta, &data), Error::WrongStatus);
    assert_eq!(w.token.payments(), 0);

    // Someone else can approve it, and that one does not depend on the manager.
    w.pay.approve(&second, &w.id, &w.sealed);
    w.pay.set_approver(&w.manager, &false);
    w.pay.pay(&w.id, &delta, &data);
    assert_eq!(w.token.payments(), 1);

    // What is paid stays paid, whoever leaves.
    w.pay.set_approver(&second, &false);
    let claim = w.pay.claim(&w.id);
    assert_eq!(claim.status, Status::Paid);
    assert_eq!(claim.approved_by, Some(second));
}

#[test]
fn adding_an_approver_again_changes_nothing() {
    let w = world();
    w.pay.request(&w.id, &w.ana, &w.sealed);
    w.pay.approve(&w.manager, &w.id, &w.sealed);
    w.pay.set_approver(&w.manager, &true);
    let claim = w.pay.claim(&w.id);
    assert_eq!(claim.status, Status::Approved);
    assert_eq!((claim.approved_by, claim.grant), (Some(w.manager), 1));
}

#[test]
fn nobody_can_take_another_persons_id() {
    let w = world();
    let mallory = Address::generate(&w.e);
    refused!(
        w.pay.try_request(&w.id, &mallory, &w.sealed),
        Error::InvalidId
    );
    // One wrong bit in the tag is enough.
    for i in 0..TAG {
        let mut near = w.id.to_array();
        near[i] ^= 1;
        refused!(
            w.pay
                .try_request(&BytesN::from_array(&w.e, &near), &w.ana, &w.sealed),
            Error::InvalidId
        );
    }
    w.pay.request(&w.id, &w.ana, &w.sealed);
    assert_eq!(w.pay.claim(&w.id).payee, w.ana);
}

/// The same address and tag as in packages/core/src/sealed.test.ts: apps must build ids this contract takes.
#[test]
fn payee_tag_matches_the_app() {
    let e = Env::default();
    let payee = Address::from_str(&e, "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57");
    let tag = [
        0x58, 0x62, 0x5b, 0x2d, 0xc0, 0xbc, 0xa4, 0x64, 0xa0, 0xbf, 0x16, 0xcb,
        0x62, 0x92, 0xe9, 0x23,
    ];
    assert_eq!(payee_tag(&e, &payee), tag);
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
    let id2 = claim_id(&w.e, &w.ana, 8);
    assert!(w.pay.try_request(&id2, &w.ana, &w.sealed).is_err());
    assert!(w.pay.try_approve(&w.manager, &w.id, &w.sealed).is_err());
    assert!(w.pay.try_reject(&w.manager, &w.id).is_err());
    assert!(w.pay.try_set_approver(&w.ana, &true).is_err());
    assert!(w.pay.try_register(&1, &Bytes::new(&w.e)).is_err());
    assert_eq!(w.pay.claim(&w.id).status, Status::Requested);
}

#[path = "attack.rs"]
mod attack;
