//! AuditAnchor: an append-only, owner-less anchor for off-chain audit logs.
//!
//! Each workspace keeps its detailed audit log off chain as a hash chain:
//! `hash_n = sha256(hash_{n-1} || canonical_json(event_n))`. Periodically the
//! workspace's writer key anchors the latest `(seq, head)` here. Anyone can then
//! check that the off-chain log was not rewritten: recompute the chain up to
//! `seq` and compare with the anchored head. The contract stores no event
//! content, so nothing confidential leaks on chain.
//!
//! Rules enforced on chain:
//! - a workspace is registered once, binding it to a single writer address;
//! - only that writer can anchor, and `seq` must strictly increase;
//! - there is no admin, no upgrade entry point, and no way to delete anchors.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    BytesN, Env,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The workspace already has a writer.
    AlreadyRegistered = 1,
    /// The workspace has never been registered.
    NotRegistered = 2,
    /// `seq` is not greater than the last anchored sequence number.
    SeqNotIncreasing = 3,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Anchor {
    pub seq: u64,
    pub head: BytesN<32>,
    pub ledger: u32,
}

#[contracttype]
enum DataKey {
    Writer(BytesN<32>),
    Latest(BytesN<32>),
}

/// Emitted on every anchor so indexers can follow a workspace's history.
#[contractevent(topics = ["anchor"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Anchored {
    #[topic]
    pub workspace: BytesN<32>,
    pub seq: u64,
    pub head: BytesN<32>,
}

/// Emitted once when a workspace binds its writer.
#[contractevent(topics = ["register"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Registered {
    #[topic]
    pub workspace: BytesN<32>,
    pub writer: Address,
}

// Keep anchors alive for roughly a year of ledgers (5 s ledgers).
const TTL_THRESHOLD: u32 = 518_400; // ~30 days
const TTL_EXTEND_TO: u32 = 6_307_200; // ~365 days

#[contract]
pub struct AuditAnchor;

#[contractimpl]
impl AuditAnchor {
    /// Bind `workspace` to `writer`. Requires the writer's authorization so a
    /// third party cannot squat a workspace id with a key it does not control.
    pub fn register(env: Env, workspace: BytesN<32>, writer: Address) {
        writer.require_auth();
        let key = DataKey::Writer(workspace.clone());
        if env.storage().persistent().has(&key) {
            panic_with_error!(&env, Error::AlreadyRegistered);
        }
        env.storage().persistent().set(&key, &writer);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Registered { workspace, writer }.publish(&env);
    }

    /// Anchor the audit-log head `head` at sequence number `seq`.
    pub fn anchor(env: Env, workspace: BytesN<32>, seq: u64, head: BytesN<32>) {
        let writer = Self::writer(env.clone(), workspace.clone());
        writer.require_auth();

        let latest_key = DataKey::Latest(workspace.clone());
        if let Some(prev) = env
            .storage()
            .persistent()
            .get::<DataKey, Anchor>(&latest_key)
        {
            if seq <= prev.seq {
                panic_with_error!(&env, Error::SeqNotIncreasing);
            }
        }

        let anchor = Anchor {
            seq,
            head: head.clone(),
            ledger: env.ledger().sequence(),
        };
        env.storage().persistent().set(&latest_key, &anchor);
        env.storage()
            .persistent()
            .extend_ttl(&latest_key, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.storage().persistent().extend_ttl(
            &DataKey::Writer(workspace.clone()),
            TTL_THRESHOLD,
            TTL_EXTEND_TO,
        );
        Anchored {
            workspace,
            seq,
            head,
        }
        .publish(&env);
    }

    /// The writer bound to `workspace`.
    pub fn writer(env: Env, workspace: BytesN<32>) -> Address {
        env.storage()
            .persistent()
            .get(&DataKey::Writer(workspace))
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotRegistered))
    }

    /// The latest anchor for `workspace`, if any.
    pub fn latest(env: Env, workspace: BytesN<32>) -> Option<Anchor> {
        env.storage().persistent().get(&DataKey::Latest(workspace))
    }
}

#[cfg(test)]
mod test;
