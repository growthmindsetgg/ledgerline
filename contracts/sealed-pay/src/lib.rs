//! SealedPay: pay approved claims without revealing, or being able to change,
//! their amounts.
//!
//! A company grants this contract (not a server key) a confidential allowance
//! on its OpenZeppelin confidential token. Money then leaves that allowance
//! only through [`SealedPay::pay`], for a claim that was:
//!
//! 1. filed by the payee, with a sealed amount `C = v*G + r*H`, under an id
//!    that only this payee can use;
//! 2. approved on chain by an approver who is not the payee, and who is still
//!    an approver when it is paid;
//! 3. matched by the transfer. The token's own proof shows the transfer moves
//!    the value inside `C_t = a*G + s*H`. The caller reveals `d = s - r` and
//!    this contract checks `C_t - C = d*H`, which holds only if `a = v`.
//!
//! `d` hides both amounts as long as `r` is random and never reused. No extra
//! proof circuit is needed.
//!
//! Payroll goes the same way with fewer steps: the owner files and approves a
//! whole pay run at once ([`SealedPay::approve_payroll`]), and each payslip is
//! then paid like any approved claim.
//!
//! Whoever holds the allowance's proving key can therefore build payments, but
//! cannot choose the amount or the payee, skip approval, or pay a claim twice.
//! What the contract cannot know is whether the receipt behind a claim is real:
//! approvers must open `C` (amount and `r`) before they approve it.
#![no_std]

mod blinding;

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error,
    xdr::{FromXdr, ToXdr},
    Address, Bytes, BytesN, Env, Vec,
};
use stellar_confidential::SpenderTransferData;
use stellar_contract_utils::crypto::grumpkin::{Grumpkin, Point};

/// The confidential-token entry points this contract calls.
#[contractclient(name = "TokenClient")]
pub trait Token {
    fn register(e: Env, account: Address, auditor_id: u32, data: Bytes);
    fn confidential_transfer_from(
        e: Env,
        spender: Address,
        from: Address,
        to: Address,
        data: Bytes,
    );
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// A claim with this id was filed before (ids are single-use).
    ClaimExists = 4001,
    ClaimNotFound = 4002,
    /// The caller is not an approver.
    NotApprover = 4003,
    /// Nobody approves a payment to themselves.
    SelfApproval = 4004,
    /// The approver signed a different sealed amount from the one filed.
    CommitmentChanged = 4005,
    /// The claim is not in the state this step needs.
    WrongStatus = 4006,
    /// The transfer does not move the approved amount.
    AmountMismatch = 4007,
    /// The transfer data could not be decoded.
    InvalidData = 4008,
    /// The sealed amount is not a valid curve point.
    InvalidCommitment = 4009,
    /// The id does not start with the tag of whoever files it, so it is not theirs to use.
    InvalidId = 4010,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Status {
    Requested = 0,
    Approved = 1,
    Rejected = 2,
    Paid = 3,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Claim {
    pub payee: Address,
    /// `v*G + r*H`: the hidden amount.
    pub commitment: BytesN<64>,
    pub status: Status,
    /// Set while the claim is approved, and kept once it is paid.
    pub approved_by: Option<Address>,
    /// The grant they approved under. Removing an approver ends their grant for
    /// good, so being added again does not revive old approvals. 0: no grant,
    /// which is how the owner approves payroll.
    pub grant: u32,
}

/// One person's pay in a pay run.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Payslip {
    pub id: BytesN<32>,
    pub payee: Address,
    /// `v*G + r*H`: the hidden amount.
    pub commitment: BytesN<64>,
}

#[contracttype]
enum DataKey {
    /// Company owner: owns the funds, the allowance and the approver list.
    Owner,
    Token,
    /// How many grants were ever made; numbers the next one.
    Grants,
    /// The approver's current grant. Absent: not an approver.
    Approver(Address),
    Claim(BytesN<32>),
}

#[contractevent(topics = ["claim"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ClaimUpdated {
    #[topic]
    pub id: BytesN<32>,
    pub status: Status,
}

#[contractevent(topics = ["approver"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ApproverSet {
    #[topic]
    pub approver: Address,
    pub allowed: bool,
}

// Claims are read for days, not months. An entry that outlives its rent is
// archived, not deleted: it can be restored, and its id stays used.
const TTL_THRESHOLD: u32 = 259_200; // ~15 days
const TTL_EXTEND_TO: u32 = 518_400; // ~30 days

#[contract]
pub struct SealedPay;

#[contractimpl]
impl SealedPay {
    pub fn __constructor(e: Env, owner: Address, token: Address) {
        e.storage().instance().set(&DataKey::Owner, &owner);
        e.storage().instance().set(&DataKey::Token, &token);
    }

    /// Open this contract's confidential account, so the owner can grant it an
    /// allowance. `data` carries the public keys and the registration proof.
    pub fn register(e: Env, auditor_id: u32, data: Bytes) {
        Self::owner(e.clone()).require_auth();
        TokenClient::new(&e, &Self::token(e.clone())).register(
            &e.current_contract_address(),
            &auditor_id,
            &data,
        );
    }

    /// Add or remove an approver. Removing one cancels every approval of theirs
    /// that has not been paid: those claims wait for an approver again.
    pub fn set_approver(e: Env, approver: Address, allowed: bool) {
        Self::owner(e.clone()).require_auth();
        let key = DataKey::Approver(approver.clone());
        if allowed {
            if !e.storage().persistent().has(&key) {
                let grant: u32 = e.storage().instance().get(&DataKey::Grants).unwrap_or(0) + 1;
                e.storage().instance().set(&DataKey::Grants, &grant);
                e.storage().persistent().set(&key, &grant);
            }
            extend(&e, &key);
        } else {
            e.storage().persistent().remove(&key);
        }
        ApproverSet { approver, allowed }.publish(&e);
    }

    /// File a claim for a hidden amount. `id` is single-use, and its first half
    /// must be the payee's tag (see [`tag_of`]): nobody else can file under
    /// it first and block the claim. The second half is the payee's to choose:
    /// deriving it from the receipt makes their second claim for it fail.
    pub fn request(e: Env, id: BytesN<32>, payee: Address, commitment: BytesN<64>) {
        payee.require_auth();
        let claim = Claim {
            payee: payee.clone(),
            commitment,
            status: Status::Requested,
            approved_by: None,
            grant: 0,
        };
        file(&e, &payee, &id, &claim);
    }

    /// Approve a pay run: the owner signs over every payee and hidden amount,
    /// and each payslip can then be paid once. All of it is approved, or none.
    ///
    /// Ids carry the owner's tag, not the payee's: an employee who could file
    /// under their own payslip's id first would block everyone's pay.
    pub fn approve_payroll(e: Env, slips: Vec<Payslip>) {
        let owner = Self::owner(e.clone());
        owner.require_auth();
        for slip in slips.iter() {
            let claim = Claim {
                payee: slip.payee,
                commitment: slip.commitment,
                status: Status::Approved,
                approved_by: Some(owner.clone()),
                grant: 0,
            };
            file(&e, &owner, &slip.id, &claim);
        }
    }

    /// The owner takes back whatever has not been paid yet, payslips and claims
    /// alike. Those already paid or refused stay as they are, so a payment that
    /// lands in between does not keep the rest from being cancelled.
    pub fn cancel(e: Env, ids: Vec<BytesN<32>>) {
        Self::owner(e.clone()).require_auth();
        for id in ids.iter() {
            let claim = Self::claim(e.clone(), id.clone());
            if claim.status == Status::Requested || claim.status == Status::Approved {
                refuse(&e, &id, claim);
            }
        }
    }

    /// Approve a claim. The approver signs over the sealed amount itself, so
    /// what they opened and checked is what gets paid.
    pub fn approve(e: Env, approver: Address, id: BytesN<32>, commitment: BytesN<64>) {
        let (mut claim, grant) = Self::review(&e, &approver, &id);
        if claim.payee == approver {
            panic_with_error!(&e, Error::SelfApproval);
        }
        if claim.commitment != commitment {
            panic_with_error!(&e, Error::CommitmentChanged);
        }
        if claim.status != Status::Requested {
            panic_with_error!(&e, Error::WrongStatus);
        }
        claim.status = Status::Approved;
        (claim.approved_by, claim.grant) = (Some(approver), grant);
        save(&e, &id, &claim);
    }

    /// Refuse a claim, or withdraw an approval that has not been paid yet.
    /// Payslips are the owner's alone to take back (see [`SealedPay::cancel`]).
    pub fn reject(e: Env, approver: Address, id: BytesN<32>) {
        let (claim, _) = Self::review(&e, &approver, &id);
        if claim.status != Status::Requested && claim.status != Status::Approved {
            panic_with_error!(&e, Error::WrongStatus);
        }
        if claim.by_owner() {
            panic_with_error!(&e, Error::NotApprover);
        }
        refuse(&e, &id, claim);
    }

    /// Pay an approved claim from the owner's allowance.
    ///
    /// Anyone may submit this: only the holder of the proving key can build
    /// `data`, and the payee and amount are fixed by the claim.
    pub fn pay(e: Env, id: BytesN<32>, blinding_delta: BytesN<32>, data: Bytes) {
        let mut claim = Self::claim(e.clone(), id.clone());
        if claim.status != Status::Approved {
            panic_with_error!(&e, Error::WrongStatus);
        }
        let transfer: Point = match SpenderTransferData::from_xdr(&e, &data) {
            Ok(d) => d.payload.c_transfer,
            Err(_) => panic_with_error!(&e, Error::InvalidData),
        };
        let difference = Grumpkin::sub(&e, &transfer, &claim.commitment);
        if difference != blinding::mul_h(&e, &blinding_delta) {
            panic_with_error!(&e, Error::AmountMismatch);
        }

        claim.status = Status::Paid;
        save(&e, &id, &claim);
        TokenClient::new(&e, &Self::token(e.clone())).confidential_transfer_from(
            &e.current_contract_address(),
            &Self::owner(e.clone()),
            &claim.payee,
            &data,
        );
    }

    /// The claim as it stands now. One whose approver has been removed since is
    /// `Requested` again, here and in every step that reads it.
    pub fn claim(e: Env, id: BytesN<32>) -> Claim {
        let mut claim: Claim = e
            .storage()
            .persistent()
            .get(&DataKey::Claim(id))
            .unwrap_or_else(|| panic_with_error!(&e, Error::ClaimNotFound));
        if claim.status == Status::Approved && !claim.by_owner() {
            let stands = claim
                .approved_by
                .as_ref()
                .is_some_and(|by| grant_of(&e, by) == Some(claim.grant));
            if !stands {
                claim.status = Status::Requested;
                (claim.approved_by, claim.grant) = (None, 0);
            }
        }
        claim
    }

    pub fn is_approver(e: Env, address: Address) -> bool {
        grant_of(&e, &address).is_some()
    }

    pub fn owner(e: Env) -> Address {
        e.storage().instance().get(&DataKey::Owner).unwrap()
    }

    pub fn token(e: Env) -> Address {
        e.storage().instance().get(&DataKey::Token).unwrap()
    }
}

impl SealedPay {
    /// Checks the approver, and loads the claim and the approver's grant.
    fn review(e: &Env, approver: &Address, id: &BytesN<32>) -> (Claim, u32) {
        approver.require_auth();
        let Some(grant) = grant_of(e, approver) else {
            panic_with_error!(e, Error::NotApprover)
        };
        (Self::claim(e.clone(), id.clone()), grant)
    }
}

impl Claim {
    /// Approved by the owner in a pay run, not by an approver under a grant.
    fn by_owner(&self) -> bool {
        self.status == Status::Approved && self.grant == 0
    }
}

/// Store a new claim under an id that `author`, who has signed, may use.
fn file(e: &Env, author: &Address, id: &BytesN<32>, claim: &Claim) {
    if !Grumpkin::is_on_curve(e, &claim.commitment) {
        panic_with_error!(e, Error::InvalidCommitment);
    }
    if id.to_array()[..TAG] != tag_of(e, author) {
        panic_with_error!(e, Error::InvalidId);
    }
    if e.storage().persistent().has(&DataKey::Claim(id.clone())) {
        panic_with_error!(e, Error::ClaimExists);
    }
    save(e, id, claim);
}

fn refuse(e: &Env, id: &BytesN<32>, mut claim: Claim) {
    claim.status = Status::Rejected;
    (claim.approved_by, claim.grant) = (None, 0);
    save(e, id, &claim);
}

/// Bytes of a claim id that name who may file it. Taking someone's id means finding
/// another address with the same 128-bit tag.
const TAG: usize = 16;

/// The first bytes of sha256 over an address (as `ScVal` XDR).
fn tag_of(e: &Env, author: &Address) -> [u8; TAG] {
    let hash = e.crypto().sha256(&author.to_xdr(e)).to_array();
    let mut tag = [0; TAG];
    tag.copy_from_slice(&hash[..TAG]);
    tag
}

fn grant_of(e: &Env, approver: &Address) -> Option<u32> {
    e.storage()
        .persistent()
        .get(&DataKey::Approver(approver.clone()))
}

fn save(e: &Env, id: &BytesN<32>, claim: &Claim) {
    let key = DataKey::Claim(id.clone());
    e.storage().persistent().set(&key, claim);
    extend(e, &key);
    ClaimUpdated {
        id: id.clone(),
        status: claim.status,
    }
    .publish(e);
}

fn extend(e: &Env, key: &DataKey) {
    e.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[cfg(test)]
mod test;
