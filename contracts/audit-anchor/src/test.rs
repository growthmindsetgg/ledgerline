extern crate std;

use super::*;
use soroban_sdk::testutils::{Address as _, Ledger};

fn setup() -> (Env, AuditAnchorClient<'static>, BytesN<32>, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(AuditAnchor, ());
    let client = AuditAnchorClient::new(&env, &id);
    let ws = BytesN::from_array(&env, &[7u8; 32]);
    let writer = Address::generate(&env);
    (env, client, ws, writer)
}

fn head(env: &Env, b: u8) -> BytesN<32> {
    BytesN::from_array(env, &[b; 32])
}

#[test]
fn register_then_anchor_and_read_back() {
    let (env, client, ws, writer) = setup();
    client.register(&ws, &writer);
    assert_eq!(client.writer(&ws), writer);
    assert_eq!(client.latest(&ws), None);

    env.ledger().set_sequence_number(100);
    client.anchor(&ws, &1, &head(&env, 1));
    let a = client.latest(&ws).unwrap();
    assert_eq!(a.seq, 1);
    assert_eq!(a.head, head(&env, 1));
    assert_eq!(a.ledger, 100);

    client.anchor(&ws, &5, &head(&env, 5));
    assert_eq!(client.latest(&ws).unwrap().seq, 5);
}

#[test]
fn register_requires_writer_auth() {
    let (env, client, ws, writer) = setup();
    client.register(&ws, &writer);
    let auths = env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, writer);
}

#[test]
fn anchor_requires_writer_auth() {
    let (env, client, ws, writer) = setup();
    client.register(&ws, &writer);
    client.anchor(&ws, &1, &head(&env, 1));
    let auths = env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, writer);
}

#[test]
fn cannot_register_twice() {
    let (env, client, ws, writer) = setup();
    client.register(&ws, &writer);
    let other = Address::generate(&env);
    let res = client.try_register(&ws, &other);
    assert_eq!(res, Err(Ok(soroban_sdk::Error::from_contract_error(Error::AlreadyRegistered as u32))));
    assert_eq!(client.writer(&ws), writer);
}

#[test]
fn anchor_unregistered_workspace_fails() {
    let (env, client, ws, _writer) = setup();
    let res = client.try_anchor(&ws, &1, &head(&env, 1));
    assert_eq!(res, Err(Ok(soroban_sdk::Error::from_contract_error(Error::NotRegistered as u32))));
}

#[test]
fn seq_must_strictly_increase() {
    let (env, client, ws, writer) = setup();
    client.register(&ws, &writer);
    client.anchor(&ws, &3, &head(&env, 3));
    assert_eq!(
        client.try_anchor(&ws, &3, &head(&env, 9)),
        Err(Ok(soroban_sdk::Error::from_contract_error(Error::SeqNotIncreasing as u32)))
    );
    assert_eq!(
        client.try_anchor(&ws, &2, &head(&env, 9)),
        Err(Ok(soroban_sdk::Error::from_contract_error(Error::SeqNotIncreasing as u32)))
    );
    // The stored anchor is unchanged after the rejected attempts.
    assert_eq!(client.latest(&ws).unwrap().head, head(&env, 3));
}

#[test]
fn workspaces_are_independent() {
    let (env, client, ws, writer) = setup();
    let ws2 = BytesN::from_array(&env, &[8u8; 32]);
    let writer2 = Address::generate(&env);
    client.register(&ws, &writer);
    client.register(&ws2, &writer2);
    client.anchor(&ws, &10, &head(&env, 1));
    client.anchor(&ws2, &1, &head(&env, 2));
    assert_eq!(client.latest(&ws).unwrap().seq, 10);
    assert_eq!(client.latest(&ws2).unwrap().seq, 1);
}

#[test]
#[should_panic]
fn anchor_without_auth_panics() {
    let env = Env::default();
    let id = env.register(AuditAnchor, ());
    let client = AuditAnchorClient::new(&env, &id);
    let ws = BytesN::from_array(&env, &[7u8; 32]);
    let writer = Address::generate(&env);
    env.mock_all_auths();
    client.register(&ws, &writer);
    // Drop the auth mock: a non-writer call must fail.
    env.set_auths(&[]);
    client.anchor(&ws, &1, &head(&env, 1));
}

#[path = "attack.rs"]
mod attack;
