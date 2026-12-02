// Unit tests for the Veilstop agent-gated functions in src/veilstop.rs.
use crate::veilstop::{MAX_SIGNATURES_PER_HOUR, ROBINHOOD_SIGNING_PATH};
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
    let _ = contract.request_order_key("bls12381g1:abc".to_string(), "bls12381g2:def".to_string());
}

#[test]
#[should_panic(expected = "pk1 must be a bls12381g1 key")]
fn request_order_key_rejects_wrong_pk1() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.request_order_key("ed25519:abc".to_string(), "bls12381g2:def".to_string());
}

#[test]
#[should_panic(expected = "pk2 must be a bls12381g2 key")]
fn request_order_key_rejects_wrong_pk2() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.request_order_key("bls12381g1:abc".to_string(), "bls12381g1:def".to_string());
}

#[test]
#[should_panic(expected = "Agent not registered")]
fn request_order_key_rejects_unregistered_caller() {
    let (mut contract, _) = contract_with_agent();
    as_agent(&accounts(3), T0_MS);
    let _ = contract.request_order_key("bls12381g1:abc".to_string(), "bls12381g2:def".to_string());
}

#[test]
fn request_order_key_removes_expired_agent() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS + SEVEN_DAYS_MS + 1);
    let _ = contract.request_order_key("bls12381g1:abc".to_string(), "bls12381g2:def".to_string());
    assert!(contract.get_agent(agent).is_none(), "expired agent must be removed, not served");
}

#[test]
fn order_public_key_is_set_once() {
    let (mut contract, agent) = contract_with_agent();
    assert_eq!(contract.get_order_public_key(), None);
    as_agent(&agent, T0_MS);
    assert!(matches!(contract.set_order_public_key(KEY_A.to_string()), PromiseOrValue::Value(true)));
    assert_eq!(contract.get_order_public_key(), Some(KEY_A.to_string()));
    // Another approved agent derives the same key from CKD, so the same value is a no-op.
    assert!(matches!(contract.set_order_public_key(KEY_A.to_string()), PromiseOrValue::Value(true)));
    assert_eq!(contract.get_order_public_key(), Some(KEY_A.to_string()));
}

#[test]
#[should_panic(expected = "Order public key already set to a different value")]
fn order_public_key_cannot_be_replaced() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.set_order_public_key(KEY_A.to_string());
    let _ = contract.set_order_public_key(KEY_B.to_string());
}

#[test]
#[should_panic(expected = "Public key must be 32 bytes of lowercase 0x hex")]
fn order_public_key_rejects_uppercase() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.set_order_public_key(KEY_A.replace('1', "A"));
}

#[test]
#[should_panic(expected = "Public key must be 32 bytes of lowercase 0x hex")]
fn order_public_key_rejects_wrong_length() {
    let (mut contract, agent) = contract_with_agent();
    as_agent(&agent, T0_MS);
    let _ = contract.set_order_public_key(KEY_A[..64].to_string());
}

#[test]
#[should_panic(expected = "Agent not registered")]
fn order_public_key_rejects_unregistered_caller() {
    let (mut contract, _) = contract_with_agent();
    as_agent(&accounts(3), T0_MS);
    let _ = contract.set_order_public_key(KEY_A.to_string());
}
