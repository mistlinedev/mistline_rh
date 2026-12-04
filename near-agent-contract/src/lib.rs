use hex;
use near_sdk::{
    AccountId, BorshStorageKey, Gas, NearToken, PanicOnDefault, Promise,
    env::{self, block_timestamp_ms},
    ext_contract,
    json_types::U64,
    log, near, require,
    serde::Serialize,
    serde_json,
    store::{IterableMap, IterableSet},
};
use shade_attestation::{
    attestation::{AcceptedDstackAttestation, DstackAttestation},
    measurements::{FullMeasurements, FullMeasurementsHex, create_mock_full_measurements_hex},
    report_data::ReportData,
    tcb_info::HexBytes,
};

pub use internal::events::Event;
pub use internal::helpers::AgentRemovalReason;
pub use views::{AgentValidity, AgentView, ContractInfo};
pub use veilstop::OrderKeyView;

mod internal;
mod migrate;
mod owner;
mod veilstop;
pub mod views;
pub mod withdraw;

pub type Ppid = HexBytes<16>;

#[near(contract_state)]
#[derive(PanicOnDefault)]
pub struct Contract {
    pub requires_tee: bool,
    pub attestation_expiration_time_ms: u64,
    pub owner_id: AccountId,
    pub mpc_contract_id: AccountId,
    pub approved_measurements: IterableSet<FullMeasurementsHex>,
    pub approved_ppids: IterableSet<Ppid>,
    pub agents: IterableMap<AccountId, Agent>,
    pub whitelisted_agents_for_local: IterableSet<AccountId>,
    // Veilstop: X25519 order public keys (0x-prefixed hex) by version, index 0 is version 1. The last
    // entry is the current version, the one browsers encrypt to. Each is set once by a valid agent.
    pub order_public_keys: Vec<Option<String>>,
    // Veilstop: start of the current one hour signing window and the signatures used in it.
    pub sign_window_start_ms: u64,
    pub sign_count_in_window: u32,
}

#[near(serializers = [borsh])]
pub struct Agent {
    pub measurements: FullMeasurementsHex,
    pub ppid: Ppid,
    pub valid_until_ms: u64,
}

#[derive(BorshStorageKey)]
#[near]
pub enum StorageKey {
    ApprovedMeasurements,
    ApprovedPpids,
    Agents,
    WhitelistedAgentsForLocal,
}

const STORAGE_BYTES_TO_REGISTER: u128 = 486;

#[near]
impl Contract {
    #[init]
    #[private]
    pub fn new(
        requires_tee: bool,
        attestation_expiration_time_ms: U64,
        owner_id: AccountId,
        mpc_contract_id: AccountId,
    ) -> Self {
        Self {
            requires_tee,
            attestation_expiration_time_ms: attestation_expiration_time_ms.into(),
            owner_id,
            mpc_contract_id, // Set to v1.signer-prod.testnet for testnet, v1.signer for mainnet
            approved_measurements: IterableSet::new(StorageKey::ApprovedMeasurements),
            approved_ppids: IterableSet::new(StorageKey::ApprovedPpids),
            agents: IterableMap::new(StorageKey::Agents),
            whitelisted_agents_for_local: IterableSet::new(StorageKey::WhitelistedAgentsForLocal),
            order_public_keys: vec![None],
            sign_window_start_ms: 0,
            sign_count_in_window: 0,
        }
    }

    // Register an agent, this needs to be called by the agent itself
    #[payable]
    pub fn register_agent(&mut self, attestation: DstackAttestation) -> bool {
        let predecessor = env::predecessor_account_id();
        let already_registered = self.agents.get(&predecessor).is_some();

        // New agents must cover storage; re-registration only updates existing state (no extra storage)
        if !already_registered {
            // You should update the STORAGE_BYTES_TO_REGISTER const if you store more data
            let storage_cost = registration_storage_cost();
            require!(
                env::attached_deposit() >= storage_cost,
                &format!(
                    "Attached deposit must be greater than storage cost {:?}",
                    storage_cost.exact_amount_display()
                )
            );
        }

        // Verify the attestation and get the measurements and PPID for the agent
        let (measurements, ppid, advisory_ids) = self.verify_attestation(attestation);

        let valid_until_ms = block_timestamp_ms() + self.attestation_expiration_time_ms;
        let (advisory_ids_truncated, number_of_advisory_ids) =
            internal::events::summarize_advisory_ids(&advisory_ids);

        Event::AgentRegistered {
            account_id: &predecessor,
            measurements: &measurements,
            ppid: &ppid,
            advisory_ids_truncated,
            number_of_advisory_ids,
            current_time_ms: U64::from(block_timestamp_ms()),
            valid_until_ms: U64::from(valid_until_ms),
        }
        .emit();

        // Register the agent
        self.agents.insert(
            predecessor,
            Agent {
                measurements,
                ppid,
                valid_until_ms,
            },
        );

        true
    }

    /// Removes a registered agent that the contract would no longer accept: its attestation has run
    /// out, its measurements or PPID are no longer approved, or (local mode) it left the whitelist.
    /// Anyone may call it, so a dead agent does not stay listed until the owner removes it by hand
    /// (audit F-05). Panics with "Agent not registered" for an unknown account and with "Agent is
    /// valid" for an agent that `get_agent` reports as Valid. Returns the reasons and emits
    /// `agent_removed` with them.
    ///
    /// The storage deposit stays in the contract, where it pays for the contract's own storage. The
    /// account that paid it is the agent's ephemeral account, whose key died with its TEE, so a refund
    /// there would be lost, and a payout to the caller would hand the sponsor's money to a stranger.
    /// A live agent gets its deposit back through `unregister_agent`.
    pub fn prune_agent(&mut self, account_id: AccountId) -> Vec<AgentRemovalReason> {
        let agent = self.agents.get(&account_id).expect("Agent not registered");
        let reasons = self.check_invalid_reasons(&account_id, agent);
        require!(!reasons.is_empty(), "Agent is valid");
        self.agents.remove(&account_id);
        Event::AgentRemoved {
            account_id: &account_id,
            reasons: reasons.clone(),
        }
        .emit();
        reasons
    }

    /// Removes the calling agent from the registry and sends the storage deposit of one registration
    /// (`STORAGE_BYTES_TO_REGISTER` at the current byte cost, never more than `register_agent`
    /// required) back to it. An agent calls this on a clean shutdown, before it deletes its own
    /// account in favour of the sponsor, so the sponsor gets back everything but the gas it burned.
    /// Works for an agent the contract already considers invalid. Panics with "Agent not registered"
    /// when the caller is not listed. Emits `agent_removed` with reason `SelfRemoval`.
    pub fn unregister_agent(&mut self) -> Promise {
        let account_id = env::predecessor_account_id();
        require!(
            self.agents.remove(&account_id).is_some(),
            "Agent not registered"
        );
        Event::AgentRemoved {
            account_id: &account_id,
            reasons: vec![AgentRemovalReason::SelfRemoval],
        }
        .emit();
        Promise::new(account_id).transfer(registration_storage_cost())
    }
}

/// The deposit `register_agent` requires from a new agent, and what `unregister_agent` refunds.
pub(crate) fn registration_storage_cost() -> NearToken {
    env::storage_byte_cost()
        .checked_mul(STORAGE_BYTES_TO_REGISTER)
        .unwrap()
}
