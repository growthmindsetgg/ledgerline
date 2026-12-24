//! Random attacks on the audit anchor: thousands of registrations and anchors by the right and the wrong
//! people, compared with a notebook kept beside the contract. A workspace keeps its first writer for good,
//! only that writer anchors, and the sequence number only ever goes up.
extern crate std;

use super::super::*;
use soroban_sdk::testutils::{Address as _, EnvTestConfig, Ledger, MockAuth, MockAuthInvoke};
use soroban_sdk::IntoVal;
use std::{collections::BTreeMap, format, vec::Vec as List};

#[path = "../../attack_rng.rs"]
mod rng;
use rng::{steps, Rng, Trace};

fn attack(run: u64) {
    let (seed, mut r) = Rng::for_run(run);
    let mut trace = Trace::new(seed);
    let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
    env.cost_estimate().budget().reset_unlimited();
    let id = env.register(AuditAnchor, ());
    let c = AuditAnchorClient::new(&env, &id);
    let people: List<Address> = (0..4).map(|_| Address::generate(&env)).collect();
    // workspace -> (writer, last anchor)
    let mut notes: BTreeMap<u8, (usize, Option<Anchor>)> = BTreeMap::new();
    let (mut registered, mut anchored) = (0, 0);

    for step in 0..steps(1_000) {
        trace.step = step;
        let w = r.below(12) as u8;
        let ws = BytesN::from_array(&env, &[w; 32]);
        let signer = r.below(4) as usize;
        env.ledger().set_sequence_number(100 + step as u32);
        let sign = |name: &'static str, args: soroban_sdk::Vec<soroban_sdk::Val>| {
            env.mock_auths(&[MockAuth { address: &people[signer], invoke: &MockAuthInvoke { contract: &id, fn_name: name, args, sub_invokes: &[] } }]);
        };
        let note = notes.get(&w).cloned();
        if r.one_in(8) {
            // Mostly for oneself; sometimes naming somebody else as the writer.
            let writer = if r.one_in(3) { r.below(4) as usize } else { signer };
            trace.doing = format!("{signer} registers workspace {w} for {writer}: {note:?}");
            sign("register", (ws.clone(), people[writer].clone()).into_val(&env));
            let got = c.try_register(&ws, &people[writer]);
            assert_eq!(got.is_ok(), writer == signer && note.is_none());
            if got.is_ok() {
                notes.insert(w, (writer, None));
                registered += 1;
            }
        } else {
            let last = note.as_ref().and_then(|n| n.1.as_ref()).map_or(0, |a| a.seq);
            let seq = match r.below(12) {
                0 => 0,
                1 => last,
                2 => last.saturating_sub(1 + r.below(5)),
                3 => r.next(),
                _ => last.saturating_add(1 + r.below(3)),
            };
            // A jump to the very end would leave nothing to anchor after it.
            let seq = seq.min(u64::MAX / 2 + last / 2);
            let head = BytesN::from_array(&env, &[r.below(256) as u8; 32]);
            trace.doing = format!("{signer} anchors {seq} in workspace {w}: {note:?}");
            sign("anchor", (ws.clone(), seq, head.clone()).into_val(&env));
            let got = c.try_anchor(&ws, &seq, &head);
            let first = note.as_ref().is_some_and(|n| n.1.is_none());
            let may = note.as_ref().is_some_and(|n| n.0 == signer) && (first || seq > last);
            assert_eq!(got.is_ok(), may);
            if may {
                notes.get_mut(&w).unwrap().1 = Some(Anchor { seq, head, ledger: 100 + step as u32 });
                anchored += 1;
            }
        }
        for (w, (writer, last)) in &notes {
            let ws = BytesN::from_array(&env, &[*w; 32]);
            assert_eq!((c.writer(&ws), c.latest(&ws)), (people[*writer].clone(), last.clone()));
        }
    }
    std::println!("seed {seed}: {registered} registered, {anchored} anchored");
    assert!(registered > 0 && anchored > 0);
}

macro_rules! runs {
    ($($name:ident: $run:expr),*) => { $(#[test] fn $name() { attack($run) })* };
}
runs!(attack_1: 1, attack_2: 2, attack_3: 3, attack_4: 4);
