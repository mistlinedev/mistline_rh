// Unit tests for the Veilstop agent-gated functions in src/veilstop.rs.
use crate::migrate::ContractV1;
use crate::veilstop::{MAX_ORDER_KEY_VERSIONS, MAX_SIGNATURES_PER_HOUR, ROBINHOOD_SIGNING_PATH, order_key_path};
use crate::*;
use near_sdk::test_utils::{VMContextBuilder, accounts};
use near_sdk::{AccountId, NearToken, PromiseOrValue, testing_env};
use shade_attestation::{attestation::create_mock_dstack_attestation, measurements::create_mock_full_measurements_hex};

const DEPOSIT: NearToken = NearToken::from_yoctonear(5_000_000_000_000_000_000_000);
const SEVEN_DAYS_MS: u64 = 7 * 24 * 3_600_000;
const HOUR_MS: u64 = 3_600_000;
const T0_MS: u64 = 1_800_000_000_000;
const KEY_A: &str = "0x1111111111111111111111111111111111111111111111111111111111111111";
const KEY_B: &str = "0x2222222222222222222222222222222222222222222222222222222222222222";

fn context(predecessor: AccountId, deposit: NearToken, timestamp_ms: u64) {
    let mut builder = VMContextBuilder::new();
    builder
        .current_account_id(accounts(0))
        .signer_account_id(predecessor.clone())
        .predecessor_account_id(predecessor)
        .attached_deposit(deposit)
        .block_timestamp(timestamp_ms * 1_000_000);
    testing_env!(builder.build());
}

/// Local-mode contract with a whitelisted and registered agent (accounts(2)).
fn contract_with_agent() -> (Contract, AccountId) {
    context(accounts(0), NearToken::from_yoctonear(0), T0_MS);
    let mut contract = Contract::new(false, U64::from(SEVEN_DAYS_MS), accounts(0), accounts(1));
    contract.approve_measurements(create_mock_full_measurements_hex());
    contract.approve_ppids(vec![Ppid::default()]);
    contract.whitelist_agent_for_local(accounts(2));
    context(accounts(2), DEPOSIT, T0_MS);
    contract.register_agent(create_mock_dstack_attestation());
    (contract, accounts(2))
}

fn as_agent(agent: &AccountId, timestamp_ms: u64) {
    context(agent.clone(), NearToken::from_yoctonear(0), timestamp_ms);
}

fn hash() -> String {
    "ab".repeat(32)
}

#[test]
fn signing_path_is_fixed() {
    assert_eq!(ROBINHOOD_SIGNING_PATH, "veilstop-robinhood-1");
}

#[test]
fn request_signature_accepts_a_32_byte_hash() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.request_signature(hash());
    assert_eq!(contract.get_signature_budget().used, 1);
}

#[test]
#[should_panic(expected = "Payload must be a 32 byte hex hash without 0x")]
fn request_signature_rejects_prefixed_payload() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.request_signature(format!("0x{}", "ab".repeat(31)));
}

#[test]
#[should_panic(expected = "Payload must be a 32 byte hex hash without 0x")]
fn request_signature_rejects_short_payload() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.request_signature("ab".repeat(31));
}

#[test]
#[should_panic(expected = "Agent not registered")]
fn request_signature_rejects_unregistered_caller() {
    let (mut contract, _) = contract_with_agent();
    as_agent(&accounts(3), T0_MS);
    let _ = contract.request_signature(hash());
}

#[test]
#[should_panic(expected = "Signature budget for this hour is used up")]
fn signature_budget_caps_one_hour() {
    let (mut contract, agent) = contract_with_agent();
    for i in 0..=MAX_SIGNATURES_PER_HOUR {
        as_agent(&agent, T0_MS + u64::from(i));
        let _ = contract.request_signature(hash());
    }
}

#[test]
fn signature_budget_resets_after_an_hour() {
    let (mut contract, agent) = contract_with_agent();
    for _ in 0..MAX_SIGNATURES_PER_HOUR {
        as_agent(&agent, T0_MS);
        let _ = contract.request_signature(hash());
    }
    as_agent(&agent, T0_MS + HOUR_MS - 1);
    assert_eq!(contract.get_signature_budget().used, MAX_SIGNATURES_PER_HOUR);

    as_agent(&agent, T0_MS + HOUR_MS);
    assert_eq!(contract.get_signature_budget().used, 0, "view shows a fresh window");
    let _ = contract.request_signature(hash());
    let budget = contract.get_signature_budget();
    assert_eq!(budget.used, 1);
    assert_eq!(budget.max, MAX_SIGNATURES_PER_HOUR);
    assert_eq!(u64::from(budget.window_start_ms), T0_MS + HOUR_MS);
}

#[test]
fn request_order_key_accepts_bls_keys() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.request_order_key("bls12381g1:abc".to_string(), "bls12381g2:def".to_string(), None);
}

#[test]
#[should_panic(expected = "pk1 must be a bls12381g1 key")]
fn request_order_key_rejects_wrong_pk1() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.request_order_key("ed25519:abc".to_string(), "bls12381g2:def".to_string(), None);
}

#[test]
#[should_panic(expected = "pk2 must be a bls12381g2 key")]
fn request_order_key_rejects_wrong_pk2() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.request_order_key("bls12381g1:abc".to_string(), "bls12381g1:def".to_string(), None);
}

#[test]
#[should_panic(expected = "Agent not registered")]
fn request_order_key_rejects_unregistered_caller() {
    let (mut contract, _) = contract_with_agent();
    as_agent(&accounts(3), T0_MS);
    let _ = contract.request_order_key("bls12381g1:abc".to_string(), "bls12381g2:def".to_string(), None);
}

#[test]
fn request_order_key_removes_expired_agent() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS + SEVEN_DAYS_MS + 1);
    let _ = contract.request_order_key("bls12381g1:abc".to_string(), "bls12381g2:def".to_string(), None);
    assert!(contract.get_agent(agent).is_none(), "expired agent must be removed, not served");
}

#[test]
fn order_public_key_is_set_once() {
    let (mut contract, agent) = contract_with_agent();
    assert_eq!(contract.get_order_public_key(), None);
    as_agent(&agent, T0_MS);
    assert!(matches!(contract.set_order_public_key(KEY_A.to_string(), None), PromiseOrValue::Value(true)));
    assert_eq!(contract.get_order_public_key(), Some(KEY_A.to_string()));
    // Another approved agent derives the same key from CKD, so the same value is a no-op.
    assert!(matches!(contract.set_order_public_key(KEY_A.to_string(), None), PromiseOrValue::Value(true)));
    assert_eq!(contract.get_order_public_key(), Some(KEY_A.to_string()));
}

#[test]
#[should_panic(expected = "Order public key already set to a different value")]
fn order_public_key_cannot_be_replaced() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.set_order_public_key(KEY_A.to_string(), None);
    let _ = contract.set_order_public_key(KEY_B.to_string(), None);
}

#[test]
#[should_panic(expected = "Public key must be 32 bytes of lowercase 0x hex")]
fn order_public_key_rejects_uppercase() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.set_order_public_key(KEY_A.replace('1', "A"), None);
}

#[test]
#[should_panic(expected = "Public key must be 32 bytes of lowercase 0x hex")]
fn order_public_key_rejects_wrong_length() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.set_order_public_key(KEY_A[..64].to_string(), None);
}

#[test]
#[should_panic(expected = "Agent not registered")]
fn order_public_key_rejects_unregistered_caller() {
    let (mut contract, _) = contract_with_agent();
    as_agent(&accounts(3), T0_MS);
    let _ = contract.set_order_public_key(KEY_A.to_string(), None);
}

// Order key versions (audit F-08).

fn as_owner(timestamp_ms: u64) {
    context(accounts(0), NearToken::from_yoctonear(0), timestamp_ms);
}

#[test]
fn order_key_path_v1_is_the_pre_rotation_path() {
    assert_eq!(order_key_path(1), "veilstop/order-key/v1");
    assert_eq!(order_key_path(2), "veilstop/order-key/v2");
}

#[test]
fn new_contract_starts_at_version_1_without_a_key() {
    let (contract, _) = contract_with_agent();
    assert_eq!(contract.get_order_key_version(), 1);
    assert_eq!(contract.get_order_public_key(), None);
    let keys = contract.get_order_public_keys();
    assert_eq!(keys.len(), 1);
    assert_eq!(keys[0].version, 1);
    assert_eq!(keys[0].public_key, None);
}

#[test]
fn rotation_adds_a_version_and_keeps_the_old_key() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.set_order_public_key(KEY_A.to_string(), None);
    as_owner(T0_MS);
    assert_eq!(contract.rotate_order_key(), 2);
    assert_eq!(contract.get_order_key_version(), 2);
    // Browsers have nothing to seal to until an agent publishes v2.
    assert_eq!(contract.get_order_public_key(), None);
    as_agent(&agent, T0_MS);
    assert!(matches!(contract.set_order_public_key(KEY_B.to_string(), None), PromiseOrValue::Value(true)));
    assert_eq!(contract.get_order_public_key(), Some(KEY_B.to_string()));
    let keys = contract.get_order_public_keys();
    assert_eq!(keys[0].public_key, Some(KEY_A.to_string()));
    assert_eq!(keys[1].public_key, Some(KEY_B.to_string()));
}

#[test]
fn an_old_version_key_is_still_set_once() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.set_order_public_key(KEY_A.to_string(), None);
    as_owner(T0_MS);
    contract.rotate_order_key();
    as_agent(&agent, T0_MS);
    // Same value for v1 is a no-op.
    assert!(matches!(contract.set_order_public_key(KEY_A.to_string(), Some(1)), PromiseOrValue::Value(true)));
}

#[test]
#[should_panic(expected = "Order public key already set to a different value")]
fn an_old_version_key_cannot_be_replaced() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.set_order_public_key(KEY_A.to_string(), None);
    as_owner(T0_MS);
    contract.rotate_order_key();
    as_agent(&agent, T0_MS);
    let _ = contract.set_order_public_key(KEY_B.to_string(), Some(1));
}

#[test]
#[should_panic(expected = "Caller is not the owner")]
fn rotation_is_owner_only() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    contract.rotate_order_key();
}

#[test]
#[should_panic(expected = "Order key version limit reached")]
fn rotation_stops_at_the_version_limit() {
    let (mut contract, _) = contract_with_agent();
    as_owner(T0_MS);
    for _ in 1..MAX_ORDER_KEY_VERSIONS {
        contract.rotate_order_key();
    }
    assert_eq!(contract.get_order_key_version(), MAX_ORDER_KEY_VERSIONS);
    contract.rotate_order_key();
}

#[test]
fn request_order_key_accepts_an_older_version() {
    let (mut contract, agent) = contract_with_agent();
    as_owner(T0_MS);
    contract.rotate_order_key();
    as_agent(&agent, T0_MS);
    let _ = contract.request_order_key("bls12381g1:abc".to_string(), "bls12381g2:def".to_string(), Some(1));
    let _ = contract.request_order_key("bls12381g1:abc".to_string(), "bls12381g2:def".to_string(), Some(2));
}

#[test]
#[should_panic(expected = "Unknown order key version")]
fn request_order_key_rejects_a_future_version() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.request_order_key("bls12381g1:abc".to_string(), "bls12381g2:def".to_string(), Some(2));
}

#[test]
#[should_panic(expected = "Unknown order key version")]
fn request_order_key_rejects_version_0() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.request_order_key("bls12381g1:abc".to_string(), "bls12381g2:def".to_string(), Some(0));
}

#[test]
#[should_panic(expected = "Unknown order key version")]
fn set_order_public_key_rejects_a_future_version() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.set_order_public_key(KEY_A.to_string(), Some(2));
}

fn write_v1_state(order_public_key: Option<String>) {
    as_owner(T0_MS);
    let old = ContractV1 {
        requires_tee: true,
        attestation_expiration_time_ms: SEVEN_DAYS_MS,
        owner_id: accounts(0),
        mpc_contract_id: accounts(1),
        approved_measurements: IterableSet::new(StorageKey::ApprovedMeasurements),
        approved_ppids: IterableSet::new(StorageKey::ApprovedPpids),
        agents: IterableMap::new(StorageKey::Agents),
        whitelisted_agents_for_local: IterableSet::new(StorageKey::WhitelistedAgentsForLocal),
        order_public_key,
        sign_window_start_ms: 42,
        sign_count_in_window: 7,
    };
    env::state_write(&old);
}

#[test]
fn migrate_keeps_the_v1_key_as_version_1() {
    write_v1_state(Some(KEY_A.to_string()));
    let contract = Contract::migrate();
    assert_eq!(contract.get_order_key_version(), 1);
    assert_eq!(contract.get_order_public_key(), Some(KEY_A.to_string()));
    assert!(contract.requires_tee);
    assert_eq!(contract.owner_id, accounts(0));
    assert_eq!(contract.sign_window_start_ms, 42);
    assert_eq!(contract.sign_count_in_window, 7);
}

#[test]
fn migrate_keeps_an_unset_v1_key_unset() {
    write_v1_state(None);
    let contract = Contract::migrate();
    assert_eq!(contract.get_order_key_version(), 1);
    assert_eq!(contract.get_order_public_key(), None);
}

#[test]
fn migrate_keeps_the_current_layout() {
    // The F-08 code live on testnet: versions 1 and 2 published, one agent registered.
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.set_order_public_key(KEY_A.to_string(), None);
    as_owner(T0_MS);
    contract.rotate_order_key();
    as_agent(&agent, T0_MS);
    let _ = contract.set_order_public_key(KEY_B.to_string(), None);
    contract.sign_window_start_ms = 42;
    contract.sign_count_in_window = 7;
    // Collections write their entries on flush (at the end of a real call), the root on state_write.
    contract.approved_measurements.flush();
    contract.approved_ppids.flush();
    contract.agents.flush();
    contract.whitelisted_agents_for_local.flush();
    env::state_write(&contract);

    let migrated = Contract::migrate();
    assert_eq!(migrated.get_order_key_version(), 2);
    assert_eq!(migrated.get_order_public_key(), Some(KEY_B.to_string()));
    assert_eq!(migrated.get_order_public_keys()[0].public_key, Some(KEY_A.to_string()));
    assert_eq!(migrated.sign_window_start_ms, 42);
    assert_eq!(migrated.sign_count_in_window, 7);
    assert!(migrated.get_agent(agent).is_some(), "the registered agent survives");
    // A second run changes nothing.
    env::state_write(&migrated);
    assert_eq!(Contract::migrate().get_order_key_version(), 2);
}

#[test]
fn migrate_keeps_a_current_state_whose_only_key_is_unpublished() {
    // [None] has the same bytes as a V1 state with the key Some(""), so the current layout must be
    // tried first or the upgrade would publish an empty key as version 1.
    let (contract, _) = contract_with_agent();
    assert_eq!(contract.order_public_keys, vec![None]);
    env::state_write(&contract);
    let bytes = env::storage_read(b"STATE").unwrap();
    assert!(
        <ContractV1 as near_sdk::borsh::BorshDeserialize>::try_from_slice(&bytes).is_ok(),
        "the ambiguity this test guards against exists"
    );
    let migrated = Contract::migrate();
    assert_eq!(migrated.order_public_keys, vec![None]);
    assert_eq!(migrated.get_order_public_key(), None);
}

#[test]
#[should_panic(expected = "Unknown state layout, nothing migrated")]
fn migrate_refuses_an_unknown_layout() {
    as_owner(T0_MS);
    env::storage_write(b"STATE", &[1, 2, 3]);
    let _ = Contract::migrate();
}

#[test]
#[should_panic(expected = "No state to migrate")]
fn migrate_refuses_an_empty_account() {
    as_owner(T0_MS);
    let _ = Contract::migrate();
}

// prune_agent and unregister_agent (audit F-05, boot cost)

const AFTER_EXPIRY_MS: u64 = T0_MS + SEVEN_DAYS_MS + 1;

fn removal_reasons_logged() -> Vec<serde_json::Value> {
    near_sdk::test_utils::get_logs()
        .iter()
        .filter_map(|l| l.strip_prefix("EVENT_JSON:"))
        .map(|j| serde_json::from_str::<serde_json::Value>(j).unwrap())
        .filter(|e| e["event"] == "agent_removed")
        .map(|e| e["data"][0]["reasons"].clone())
        .collect()
}

#[test]
fn prune_agent_removes_an_expired_agent_for_anyone() {
    let (mut contract, agent) = contract_with_agent();
    context(accounts(4), NearToken::from_yoctonear(0), AFTER_EXPIRY_MS);
    let reasons = contract.prune_agent(agent.clone());
    assert_eq!(reasons, vec![AgentRemovalReason::ExpiredAttestation]);
    assert!(contract.get_agent(agent).is_none());
    assert_eq!(removal_reasons_logged(), vec![serde_json::json!(["ExpiredAttestation"])]);
}

#[test]
fn prune_agent_removes_an_agent_whose_measurements_were_removed() {
    let (mut contract, agent) = contract_with_agent();
    as_owner(T0_MS);
    contract.remove_measurements(create_mock_full_measurements_hex());
    context(accounts(4), NearToken::from_yoctonear(0), T0_MS + 1);
    assert_eq!(contract.prune_agent(agent.clone()), vec![AgentRemovalReason::InvalidMeasurements]);
    assert!(contract.get_agent(agent).is_none());
}

#[test]
fn prune_agent_removes_an_agent_whose_ppid_was_removed() {
    let (mut contract, agent) = contract_with_agent();
    as_owner(T0_MS);
    contract.remove_ppids(vec![Ppid::default()]);
    context(accounts(4), NearToken::from_yoctonear(0), T0_MS + 1);
    assert_eq!(contract.prune_agent(agent.clone()), vec![AgentRemovalReason::InvalidPpid]);
}

#[test]
fn prune_agent_returns_every_reason() {
    let (mut contract, agent) = contract_with_agent();
    as_owner(T0_MS);
    contract.remove_measurements(create_mock_full_measurements_hex());
    contract.remove_agent_from_whitelist_for_local(agent.clone());
    context(accounts(4), NearToken::from_yoctonear(0), AFTER_EXPIRY_MS);
    assert_eq!(
        contract.prune_agent(agent),
        vec![
            AgentRemovalReason::ExpiredAttestation,
            AgentRemovalReason::InvalidMeasurements,
            AgentRemovalReason::NotWhitelistedForLocal
        ]
    );
}

#[test]
#[should_panic(expected = "Agent is valid")]
fn prune_agent_refuses_a_valid_agent() {
    let (mut contract, agent) = contract_with_agent();
    // The last millisecond of the attestation still counts as valid.
    context(accounts(4), NearToken::from_yoctonear(0), T0_MS + SEVEN_DAYS_MS);
    let _ = contract.prune_agent(agent);
}

#[test]
fn prune_agent_leaves_other_agents_alone() {
    let (mut contract, old) = contract_with_agent();
    as_owner(T0_MS);
    contract.whitelist_agent_for_local(accounts(3));
    context(accounts(3), DEPOSIT, AFTER_EXPIRY_MS - 1000);
    contract.register_agent(create_mock_dstack_attestation());
    context(accounts(4), NearToken::from_yoctonear(0), AFTER_EXPIRY_MS);
    let _ = contract.prune_agent(old.clone());
    assert!(contract.get_agent(old).is_none());
    assert!(matches!(contract.get_agent(accounts(3)).unwrap().validity, AgentValidity::Valid));
}

#[test]
#[should_panic(expected = "Agent not registered")]
fn prune_agent_refuses_an_unknown_account() {
    let (mut contract, _) = contract_with_agent();
    context(accounts(4), NearToken::from_yoctonear(0), AFTER_EXPIRY_MS);
    let _ = contract.prune_agent(accounts(5));
}

#[test]
fn unregister_agent_removes_the_caller_and_refunds_the_registration_deposit() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS + 1);
    let _ = contract.unregister_agent();
    assert!(contract.get_agent(agent.clone()).is_none());
    assert_eq!(removal_reasons_logged(), vec![serde_json::json!(["SelfRemoval"])]);
    // The refund is the deposit register_agent requires, 486 bytes at 10^19 yoctoNEAR each.
    let refund = registration_storage_cost();
    assert_eq!(refund, NearToken::from_yoctonear(4_860_000_000_000_000_000_000));
    assert!(refund <= DEPOSIT, "never more than a registration paid");
    let receipts = near_sdk::test_utils::get_created_receipts();
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0].receiver_id, agent);
    assert!(
        matches!(&receipts[0].actions[..], [near_sdk::mock::MockAction::Transfer { deposit, .. }] if *deposit == refund),
        "one transfer of the refund to the agent"
    );
}

#[test]
fn unregister_agent_works_for_an_invalid_agent() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, AFTER_EXPIRY_MS);
    let _ = contract.unregister_agent();
    assert!(contract.get_agent(agent).is_none());
}

#[test]
#[should_panic(expected = "Agent not registered")]
fn unregister_agent_refuses_an_unregistered_caller() {
    let (mut contract, _) = contract_with_agent();
    as_agent(&accounts(3), T0_MS);
    let _ = contract.unregister_agent();
}

#[test]
#[should_panic(expected = "Agent not registered")]
fn unregister_agent_cannot_refund_twice() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.unregister_agent();
    let _ = contract.unregister_agent();
}

#[test]
fn a_new_registration_after_unregister_pays_the_deposit_again() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.unregister_agent();
    context(agent.clone(), DEPOSIT, T0_MS + 1);
    assert!(contract.register_agent(create_mock_dstack_attestation()));
    assert!(contract.get_agent(agent).is_some());
}

#[test]
#[should_panic(expected = "Attached deposit must be greater than storage cost")]
fn a_new_registration_after_unregister_without_deposit_fails() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.unregister_agent();
    as_agent(&agent, T0_MS + 1);
    contract.register_agent(create_mock_dstack_attestation());
}
