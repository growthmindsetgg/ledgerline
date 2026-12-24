//! Random attacks on SealedPay. A small notebook of who may do what is kept beside the contract; thousands
//! of random filings, approvals, refusals and payments, right and wrong, must match it exactly. Then:
//! - each claim is paid at most once, to the person who filed it, for exactly the sealed amount;
//! - nothing is paid that no approver other than the payee approved, or whose approver was removed since,
//!   except payslips, which only the owner can approve or take back;
//! - an id is only ever used by the person it was made for;
//! - a payment the token refuses leaves the claim as it was.
extern crate std;

use soroban_sdk::{
    contract, contractimpl, symbol_short, testutils::Address as _, testutils::EnvTestConfig,
    xdr::ToXdr, Address, Bytes, BytesN, Env, Vec,
};
use stellar_contract_utils::crypto::grumpkin::Grumpkin;
use std::{
    collections::BTreeMap,
    format,
    vec::Vec as List,
};

use super::{claim_id, transfer};
use crate::{blinding::TABLE, Error, Payslip, SealedPay, SealedPayClient, Status};

#[path = "../../attack_rng.rs"]
mod rng;
use rng::{steps, var, Rng, Trace};

const PEOPLE: usize = 6;
/// The company's owner, who may also file claims and be an approver.
const OWNER: usize = PEOPLE - 1;

/// Writes down every payment, and can be told to refuse them (as when the allowance has run out).
#[contract]
struct Ledger;

#[contractimpl]
impl Ledger {
    pub fn confidential_transfer_from(
        e: Env,
        spender: Address,
        from: Address,
        to: Address,
        data: Bytes,
    ) {
        spender.require_auth();
        let s = e.storage().instance();
        assert!(!s.has(&symbol_short!("broke")));
        let n = Self::count(e.clone());
        e.storage().persistent().set(&n, &(from, to, data));
        s.set(&symbol_short!("count"), &(n + 1));
    }
    pub fn broke(e: Env, yes: bool) {
        let s = e.storage().instance();
        if yes {
            s.set(&symbol_short!("broke"), &true);
        } else {
            s.remove(&symbol_short!("broke"));
        }
    }
    pub fn count(e: Env) -> u32 {
        let s = e.storage().instance();
        s.get(&symbol_short!("count")).unwrap_or(0)
    }
    pub fn paid(e: Env, n: u32) -> (Address, Address, Bytes) {
        e.storage().persistent().get(&n).unwrap()
    }
}

/// One hidden amount: the sealed claim, a transfer that moves the same amount, and what links the two.
struct Sealed {
    claim: BytesN<64>,
    delta: BytesN<32>,
    /// Transfer data for the right amount, and for one unit more.
    right: Bytes,
    wrong: Bytes,
}

fn seal(e: &Env, r: &mut Rng) -> Sealed {
    let (g, h) = (
        Grumpkin::generator(e),
        BytesN::from_array(e, &TABLE[0]),
    );
    let commit = |v: u128, blind: u128| {
        Grumpkin::add(e, &Grumpkin::mul(e, &g, v), &Grumpkin::mul(e, &h, blind))
    };
    let amount = 1 + r.below(10_000_000_000) as u128;
    let (blind, delta) = (r.next() as u128, ((r.next() as u128) << 60) + 1);
    let mut d = [0u8; 32];
    d[16..].copy_from_slice(&delta.to_be_bytes());
    Sealed {
        claim: commit(amount, blind),
        delta: BytesN::from_array(e, &d),
        right: transfer(e, &commit(amount, blind + delta).to_array()),
        wrong: transfer(e, &commit(amount + 1, blind + delta).to_array()),
    }
}

#[derive(Clone, Debug)]
struct Note {
    payee: usize,
    seal: usize,
    status: Status,
    approved_by: Option<usize>,
    payslip: bool,
}

fn attack(run: u64) {
    let (seed, mut r) = Rng::for_run(run);
    let mut trace = Trace::new(seed);
    let e = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    e.cost_estimate().budget().reset_unlimited();
    e.mock_all_auths();
    let people: List<Address> = (0..PEOPLE).map(|_| Address::generate(&e)).collect();
    let owner = people[OWNER].clone();
    let token = LedgerClient::new(&e, &e.register(Ledger, ()));
    let pay = SealedPayClient::new(&e, &e.register(SealedPay, (&owner, &token.address)));
    let seals: List<Sealed> = (0..6).map(|_| seal(&e, &mut r)).collect();

    let mut approvers = [false; PEOPLE];
    let mut notes: BTreeMap<usize, Note> = BTreeMap::new();
    let mut payments: List<(usize, usize)> = List::new();
    let mut broke = false;
    let mut done: BTreeMap<&str, u32> = BTreeMap::new();
    // Claim `i` is meant for one person, and its id says so.
    let meant_for = |i: usize| if i % 4 == 3 { OWNER } else { (i * 3 + i / OWNER) % OWNER };
    let id_of = |i: usize| {
        let mut id = claim_id(&e, &people[meant_for(i)], 7).to_array();
        id[24..].copy_from_slice(&(i as u64).to_be_bytes());
        BytesN::from_array(&e, &id)
    };
    // Claims whose approver was removed before they were paid, and who that was.
    let mut cancelled: BTreeMap<usize, usize> = BTreeMap::new();
    let mut old_approvals_tried = 0;

    for step in 0..steps(6000) {
        trace.step = step;
        // Mostly one of the last few claims, sometimes an old one or one nobody has filed.
        let i = if r.one_in(6) { r.below(notes.len() as u64 + 2) as usize } else { (notes.len() + 1).saturating_sub(r.below(5) as usize) };
        // Or one still waiting since its approval was cancelled.
        let waiting: List<usize> = cancelled.keys().copied().filter(|j| notes[j].status == Status::Requested).collect();
        let i = if !waiting.is_empty() && r.one_in(3) { r.pick(&waiting) } else { i };
        let who = r.below(PEOPLE as u64) as usize;
        let id = id_of(i);
        let note = notes.get(&i).cloned();
        // Now and then nobody signs: only paying may work then.
        let unsigned = r.one_in(12);
        if unsigned {
            e.set_auths(&[]);
        }
        // What the notebook expects: Ok, one of the contract's errors, or a refusal by the host or the token.
        let (name, want, got): (&str, Result<(), Option<Error>>, _) = match r.below(21) {
            0 => {
                // Mostly additions, but often enough someone whose approval is about to be used, or was cancelled.
                let (who, on) = match note.as_ref().and_then(|n| n.approved_by) {
                    Some(by) if r.one_in(3) => (by, false),
                    _ => match cancelled.get(&i) {
                        Some(by) if r.one_in(2) => (*by, true),
                        _ => (who, !r.one_in(4)),
                    },
                };
                trace.doing = format!("approver {who} = {on}");
                let got = pay.try_set_approver(&people[who], &on);
                if !unsigned {
                    approvers[who] = on;
                }
                if !unsigned && !on {
                    for (j, n) in notes.iter_mut().filter(|(_, n)| !n.payslip && n.status == Status::Approved && n.approved_by == Some(who)) {
                        (n.status, n.approved_by) = (Status::Requested, None);
                        cancelled.insert(*j, who);
                    }
                }
                ("set approver", Ok(()), got.map(|_| ()))
            }
            1..=3 => {
                let s = r.below(seals.len() as u64) as usize;
                let off_curve = r.one_in(10);
                let who = if r.one_in(4) { who } else { meant_for(i) };
                trace.doing = format!("{who} files claim {i} for amount {s}, off the curve: {off_curve}");
                let c = if off_curve { BytesN::from_array(&e, &[r.below(256) as u8; 64]) } else { seals[s].claim.clone() };
                let want = if off_curve {
                    Err(Some(Error::InvalidCommitment))
                } else if who != meant_for(i) {
                    Err(Some(Error::InvalidId))
                } else if note.is_some() {
                    Err(Some(Error::ClaimExists))
                } else {
                    Ok(())
                };
                let got = pay.try_request(&id, &people[who], &c).map(|_| ());
                if want.is_ok() && !unsigned {
                    notes.insert(i, Note { payee: who, seal: s, status: Status::Requested, approved_by: None, payslip: false });
                }
                ("file", want, got)
            }
            4..=7 => {
                let s = match &note {
                    Some(n) if !r.one_in(5) => n.seal,
                    _ => r.below(seals.len() as u64) as usize,
                };
                let able: List<usize> = (0..PEOPLE).filter(|p| approvers[*p] && *p != meant_for(i)).collect();
                let who = if !able.is_empty() && r.one_in(2) { r.pick(&able) } else { who };
                trace.doing = format!("{who} approves claim {i} for amount {s}: {note:?}");
                let want = match &note {
                    _ if !approvers[who] => Err(Some(Error::NotApprover)),
                    None => Err(Some(Error::ClaimNotFound)),
                    Some(n) if n.payee == who => Err(Some(Error::SelfApproval)),
                    Some(n) if n.seal != s => Err(Some(Error::CommitmentChanged)),
                    Some(n) if n.status != Status::Requested => Err(Some(Error::WrongStatus)),
                    _ => Ok(()),
                };
                let got = pay.try_approve(&people[who], &id, &seals[s].claim).map(|_| ());
                if want.is_ok() && !unsigned {
                    let n = notes.get_mut(&i).unwrap();
                    (n.status, n.approved_by) = (Status::Approved, Some(who));
                }
                ("approve", want, got)
            }
            8 => {
                trace.doing = format!("{who} refuses claim {i}: {note:?}");
                let want = match &note {
                    _ if !approvers[who] => Err(Some(Error::NotApprover)),
                    None => Err(Some(Error::ClaimNotFound)),
                    Some(n) if matches!(n.status, Status::Paid | Status::Rejected) => Err(Some(Error::WrongStatus)),
                    Some(n) if n.payslip => Err(Some(Error::NotApprover)),
                    _ => Ok(()),
                };
                let got = pay.try_reject(&people[who], &id).map(|_| ());
                if want.is_ok() && !unsigned {
                    let n = notes.get_mut(&i).unwrap();
                    (n.status, n.approved_by) = (Status::Rejected, None);
                }
                ("refuse", want, got)
            }
            9 => {
                broke = !broke && r.one_in(2);
                trace.doing = format!("the token refuses payments: {broke}");
                token.broke(&broke);
                e.mock_all_auths();
                continue;
            }
            10 | 11 => {
                // A pay run of a few payslips, sometimes with one that spoils it.
                let mut slips = Vec::new(&e);
                let mut new: BTreeMap<usize, Note> = BTreeMap::new();
                let mut want = Ok(());
                for _ in 0..r.below(5) {
                    let near = (i + r.below(12) as usize) / 4 * 4 + 3;
                    let j = if r.one_in(12) { i } else { near };
                    let (payee, s, off_curve) = (r.below(PEOPLE as u64) as usize, r.below(seals.len() as u64) as usize, r.one_in(40));
                    let commitment = if off_curve { BytesN::from_array(&e, &[9; 64]) } else { seals[s].claim.clone() };
                    slips.push_back(Payslip { id: id_of(j), payee: people[payee].clone(), commitment });
                    if want.is_ok() {
                        want = if off_curve {
                            Err(Some(Error::InvalidCommitment))
                        } else if meant_for(j) != OWNER {
                            Err(Some(Error::InvalidId))
                        } else if notes.contains_key(&j) || new.contains_key(&j) {
                            Err(Some(Error::ClaimExists))
                        } else {
                            Ok(())
                        };
                    }
                    new.insert(j, Note { payee, seal: s, status: Status::Approved, approved_by: Some(OWNER), payslip: true });
                }
                trace.doing = format!("the owner approves a pay run: {new:?}");
                let got = pay.try_approve_payroll(&slips).map(|_| ());
                if want.is_ok() && !unsigned {
                    notes.extend(new);
                }
                ("pay run", want, got)
            }
            12 if r.one_in(3) => {
                let ids: List<usize> = (0..r.below(4)).map(|k| if k == 0 { i } else { r.below(notes.len() as u64 + 1) as usize }).collect();
                trace.doing = format!("the owner cancels {ids:?}");
                let want = if ids.iter().all(|j| notes.contains_key(j)) { Ok(()) } else { Err(Some(Error::ClaimNotFound)) };
                let got = pay.try_cancel(&Vec::from_iter(&e, ids.iter().map(|j| id_of(*j)))).map(|_| ());
                if want.is_ok() && !unsigned {
                    for j in ids {
                        let n = notes.get_mut(&j).unwrap();
                        if matches!(n.status, Status::Requested | Status::Approved) {
                            (n.status, n.approved_by) = (Status::Rejected, None);
                        }
                    }
                }
                ("cancel", want, got)
            }
            _ => {
                // The right payment, or one made for another claim, amount or link.
                let s = match &note {
                    Some(n) if !r.one_in(5) => n.seal,
                    _ => r.below(seals.len() as u64) as usize,
                };
                let how = r.below(8);
                trace.doing = format!("claim {i} is paid with amount {s}, trick {how}, token broke: {broke}: {note:?}");
                let (delta, data) = match how {
                    0 => (seals[s].delta.clone(), seals[s].wrong.clone()),
                    1 => (BytesN::from_array(&e, &[0; 32]), seals[s].right.clone()),
                    2 => (seals[(s + 1) % seals.len()].delta.clone(), seals[s].right.clone()),
                    3 => (seals[s].delta.clone(), 7u32.to_xdr(&e)),
                    _ => (seals[s].delta.clone(), seals[s].right.clone()),
                };
                // The payment the removed approver had agreed to, now that they are an approver again.
                if how > 3 && note.as_ref().is_some_and(|n| n.status == Status::Requested && n.seal == s) && cancelled.get(&i).is_some_and(|by| approvers[*by]) {
                    old_approvals_tried += 1;
                }
                let want = match &note {
                    None => Err(Some(Error::ClaimNotFound)),
                    Some(n) if n.status != Status::Approved => Err(Some(Error::WrongStatus)),
                    Some(_) if how == 3 => Err(Some(Error::InvalidData)),
                    Some(n) if n.seal != s || how < 3 => Err(Some(Error::AmountMismatch)),
                    _ if broke => Err(None),
                    _ => Ok(()),
                };
                let got = pay.try_pay(&id, &delta, &data).map(|_| ());
                if want.is_ok() {
                    let n = notes.get_mut(&i).unwrap();
                    n.status = Status::Paid;
                    payments.push((i, n.seal));
                }
                e.mock_all_auths();
                ("pay", want, got)
            }
        };
        e.mock_all_auths();
        match (&want, &got) {
            // Filing checks the signature first, so an unsigned call never gets as far as our errors.
            _ if unsigned && name != "pay" => assert!(got.is_err(), "passed without a signature"),
            (Ok(()), Ok(())) => *done.entry(name).or_insert(0) += 1,
            (Err(Some(w)), Err(Ok(g))) => assert_eq!(*g, (*w).into(), "wrong refusal, expected {w:?}"),
            (Err(None), Err(_)) => {}
            _ => panic!("the notebook says {want:?}, the contract {got:?}"),
        }
        // The claim just touched, and one at random.
        for j in [i, r.below(notes.len() as u64 + 1) as usize] {
            match (notes.get(&j), pay.try_claim(&id_of(j))) {
                (None, Err(Ok(err))) => assert_eq!(err, Error::ClaimNotFound.into()),
                (Some(n), Ok(Ok(c))) => {
                    assert_eq!((c.payee, c.commitment, c.status), (people[n.payee].clone(), seals[n.seal].claim.clone(), n.status));
                    assert_eq!(c.approved_by, n.approved_by.map(|a| people[a].clone()));
                }
                (n, c) => panic!("claim {j}: notebook {n:?}, contract {c:?}"),
            }
        }
        assert_eq!(pay.is_approver(&people[who]), approvers[who]);
    }

    // The token's own record: exactly the payments the notebook allowed, each claim at most once.
    trace.doing = "checking the payments".into();
    assert_eq!(token.count() as usize, payments.len());
    for (k, (i, s)) in payments.iter().enumerate() {
        let n = &notes[i];
        assert_eq!(token.paid(&(k as u32)), (owner.clone(), people[n.payee].clone(), seals[*s].right.clone()));
        assert!(n.approved_by.is_some_and(|a| if n.payslip { a == OWNER } else { a != n.payee }));
        assert_eq!(if n.payslip { OWNER } else { n.payee }, meant_for(*i));
        assert!(!payments[..k].iter().any(|(j, _)| j == i), "claim {i} was paid twice");
    }
    let payslips = payments.iter().filter(|(i, _)| notes[i].payslip).count();
    let revived = payments.iter().filter(|(i, _)| cancelled.contains_key(i)).count();
    std::println!("seed {seed}: {done:?}, {} approvals cancelled, {old_approvals_tried} tried again, {revived} approved again and paid, {payslips} payslips paid", cancelled.len());
    // The fixed starting points all get this far. A random one may, rarely, not.
    let fixed = var("ATTACK_SEED").is_none();
    assert!(!fixed || (old_approvals_tried > 0 && revived > 0 && payslips > 0), "cancelled approvals or payslips were not tested");
    for name in ["set approver", "file", "approve", "refuse", "pay run", "cancel", "pay"] {
        assert!(done.contains_key(name), "no {name} ever went through");
    }
}

macro_rules! runs {
    ($($name:ident: $run:expr),*) => { $(#[test] fn $name() { attack($run) })* };
}
// Separate tests, so they run side by side.
runs!(attack_1: 1, attack_2: 2, attack_3: 3, attack_4: 4, attack_5: 5, attack_6: 6);
