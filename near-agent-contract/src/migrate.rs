// Upgrade path for `update_contract`, which deploys new code and calls `migrate` on it.
use crate::*;
use near_sdk::borsh::BorshDeserialize;

/// State layout before order key versions (audit F-08): one set-once order public key.
#[near(serializers = [borsh])]
pub struct ContractV1 {
    pub requires_tee: bool,
    pub attestation_expiration_time_ms: u64,
    pub owner_id: AccountId,
    pub mpc_contract_id: AccountId,
    pub approved_measurements: IterableSet<FullMeasurementsHex>,
    pub approved_ppids: IterableSet<Ppid>,
    pub agents: IterableMap<AccountId, Agent>,
    pub whitelisted_agents_for_local: IterableSet<AccountId>,
    pub order_public_key: Option<String>,
    pub sign_window_start_ms: u64,
    pub sign_count_in_window: u32,
}

impl From<ContractV1> for Contract {
    /// The V1 order public key becomes version 1, which derives from the same path as before.
    fn from(old: ContractV1) -> Self {
        Self {
            requires_tee: old.requires_tee,
            attestation_expiration_time_ms: old.attestation_expiration_time_ms,
            owner_id: old.owner_id,
            mpc_contract_id: old.mpc_contract_id,
            approved_measurements: old.approved_measurements,
            approved_ppids: old.approved_ppids,
            agents: old.agents,
            whitelisted_agents_for_local: old.whitelisted_agents_for_local,
            order_public_keys: vec![old.order_public_key],
            sign_window_start_ms: old.sign_window_start_ms,
            sign_count_in_window: old.sign_count_in_window,
        }
    }
}

/// Which layout a stored state has, decided by a full borsh parse of the root state.
pub(crate) enum StoredState {
    /// Already the current layout (order key versions, F-08 and later). Nothing to move.
    Current(Contract),
    /// The layout before order key versions.
    V1(ContractV1),
}

/// Parses the root state bytes. The current layout is tried first. A V1 state never parses as the
/// current one (its order key field is at least three bytes short of any version list), but a
/// current state whose only version is unpublished (`[None]`) has exactly the bytes of a V1 state
/// with the key `Some("")` and would migrate into a wrong key if V1 were tried first.
/// Panics when neither layout reads every byte.
pub(crate) fn parse_state(bytes: &[u8]) -> StoredState {
    if let Ok(current) = Contract::try_from_slice(bytes) {
        return StoredState::Current(current);
    }
    if let Ok(old) = ContractV1::try_from_slice(bytes) {
        return StoredState::V1(old);
    }
    env::panic_str("Unknown state layout, nothing migrated")
}

#[near]
impl Contract {
    /// Brings the stored state to the current layout after `update_contract` deployed new code.
    /// A V1 state moves its order public key to version 1, which derives from the same path as
    /// before, so open orders stay readable and the browser key does not change. A state that is
    /// already current (the F-08 code, live on testnet since 2026-12-02) is kept as it is, so code
    /// that only adds methods, such as `prune_agent`, upgrades through the same path, and running
    /// it twice is a no-op. Callable only by the contract itself (through `update_contract`).
    /// Panics when there is no state or the state fits neither layout, which also rolls back the
    /// code deployed in the same receipt.
    #[private]
    #[init(ignore_state)]
    pub fn migrate() -> Self {
        let bytes = env::storage_read(b"STATE").unwrap_or_else(|| env::panic_str("No state to migrate"));
        match parse_state(&bytes) {
            StoredState::Current(current) => {
                log!("state already current, order key v{}", current.order_key_version());
                current
            }
            StoredState::V1(old) => {
                log!("migrated V1 state, order key v1 {:?}", old.order_public_key);
                old.into()
            }
        }
    }
}
