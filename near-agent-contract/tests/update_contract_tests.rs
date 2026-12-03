mod helpers;

use helpers::*;
use near_api::Data;
use serde_json::json;
use shade_attestation::attestation::create_mock_dstack_attestation;
use tokio::time::{Duration, sleep};

/// The code deployed on testnet before order key versions (audit F-08): wasm sha256 (bs58)
/// 3tDJsHNk9iby2N76hMZzhuL1dC6ib4MV8QPrnjak3pED, the same bytes as `veilstop-agent-tee-fe2d65.testnet`.
const V1_WASM_PATH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/contracts/veilstop_v1.wasm");
const KEY_A: &str = "0x1111111111111111111111111111111111111111111111111111111111111111";
const KEY_B: &str = "0x2222222222222222222222222222222222222222222222222222222222222222";

/// Upgrades a V1 contract that already published its order key to the current code through
/// `update_contract` and `migrate`: the key becomes version 1, the registered agent survives,
/// and the owner can rotate to version 2.
#[tokio::test]
async fn test_update_contract_from_v1() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let sandbox = near_sandbox::Sandbox::start_sandbox().await?;
    let network_config = create_network_config(&sandbox);
    let (owner_id, owner_signer) = setup_genesis_account().await;

    let contract_id = deploy_contract(
        &network_config,
        &owner_id,
        &owner_signer,
        V1_WASM_PATH,
        Some("new"),
        Some(json!({
            "owner_id": owner_id,
            "mpc_contract_id": "mpc-contract",
            "requires_tee": false,
            "attestation_expiration_time_ms": "100000"
        })),
        None,
    )
    .await?;
    for (method, args) in [
        ("approve_measurements", approve_measurements_default_args()),
        ("approve_ppids", default_ppids_json()),
    ] {
        call_transaction(&contract_id, method, args, &owner_id, &owner_signer, &network_config, None)
            .await?
            .assert_success();
    }

    let (agent_id, agent_signer) = create_user_account(&network_config, &owner_id, &owner_signer, "agent").await?;
    call_transaction(
        &contract_id,
        "whitelist_agent_for_local",
        json!({ "account_id": agent_id }),
        &owner_id,
        &owner_signer,
        &network_config,
        None,
    )
    .await?
    .assert_success();
    call_transaction(
        &contract_id,
        "register_agent",
        json!({ "attestation": serde_json::to_value(create_mock_dstack_attestation()).unwrap() }),
        &agent_id,
        &agent_signer,
        &network_config,
        Some(DEPOSIT_005_NEAR),
    )
    .await?
    .assert_success();
    // V1 API: one key, no version argument.
    call_transaction(
        &contract_id,
        "set_order_public_key",
        json!({ "public_key": KEY_A }),
        &agent_id,
        &agent_signer,
        &network_config,
        None,
    )
    .await?
    .assert_success();

    // A non-owner cannot upgrade.
    let new_wasm = std::fs::read(CONTRACT_WASM_PATH)?;
    let mut input = 20u64.to_le_bytes().to_vec();
    input.extend_from_slice(&new_wasm);
    let refused = call_transaction_raw(&contract_id, "update_contract", input.clone(), &agent_id, &agent_signer, &network_config).await?;
    assert!(refused.into_result().is_err(), "update_contract must be owner only");

    call_transaction_raw(&contract_id, "update_contract", input, &owner_id, &owner_signer, &network_config)
        .await?
        .into_result()
        .expect("update_contract with migrate should succeed");
    sleep(Duration::from_millis(300)).await;

    let version: Data<u32> = call_view(&contract_id, "get_order_key_version", json!({}), &network_config).await?;
    assert_eq!(version.data, 1);
    let current: Data<Option<String>> = call_view(&contract_id, "get_order_public_key", json!({}), &network_config).await?;
    assert_eq!(current.data.as_deref(), Some(KEY_A), "the V1 key must survive as version 1");
    let agents: Data<Vec<serde_json::Value>> = call_view(&contract_id, "get_agents", json!({}), &network_config).await?;
    assert_eq!(agents.data.len(), 1, "the registered agent must survive the upgrade");

    // Only the contract itself may run migrate.
    let direct = call_transaction(&contract_id, "migrate", json!({}), &owner_id, &owner_signer, &network_config, None).await?;
    assert!(direct.into_result().is_err(), "migrate must be private");

    // The migrated state works with the new API, and rotation adds version 2.
    call_transaction(
        &contract_id,
        "set_order_public_key",
        json!({ "public_key": KEY_A, "version": 1 }),
        &agent_id,
        &agent_signer,
        &network_config,
        None,
    )
    .await?
    .assert_success();
    let rotated = call_transaction(&contract_id, "rotate_order_key", json!({}), &agent_id, &agent_signer, &network_config, None).await?;
    assert!(rotated.into_result().is_err(), "rotate_order_key must be owner only");
    call_transaction(&contract_id, "rotate_order_key", json!({}), &owner_id, &owner_signer, &network_config, None)
        .await?
        .assert_success();
    let current: Data<Option<String>> = call_view(&contract_id, "get_order_public_key", json!({}), &network_config).await?;
    assert_eq!(current.data, None, "no key for version 2 until an agent publishes it");
    call_transaction(
        &contract_id,
        "set_order_public_key",
        json!({ "public_key": KEY_B }),
        &agent_id,
        &agent_signer,
        &network_config,
        None,
    )
    .await?
    .assert_success();
    let keys: Data<Vec<serde_json::Value>> = call_view(&contract_id, "get_order_public_keys", json!({}), &network_config).await?;
    assert_eq!(
        keys.data,
        vec![json!({ "version": 1, "public_key": KEY_A }), json!({ "version": 2, "public_key": KEY_B })]
    );

    Ok(())
}

/// The code live on testnet since 2026-12-02 (order key versions, audit F-08): wasm sha256 (bs58)
/// BAahqro5ChMvRpSMCtRSAhYK5Q4WZND8NjYmR2H9tdd6, read from `veilstop-agent-tee-fe2d65.testnet`.
const V2_WASM_PATH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/contracts/veilstop_v2.wasm");

/// Deploys the V2 code on `name`, registers `agent` and publishes `keys` (one per version, rotating
/// between them). An empty list leaves version 1 unpublished.
async fn v2_contract_with_agent(
    network_config: &near_api::NetworkConfig,
    owner_id: &near_api::AccountId,
    owner_signer: &std::sync::Arc<near_api::Signer>,
    name: &str,
    agent_id: &near_api::AccountId,
    agent_signer: &std::sync::Arc<near_api::Signer>,
    keys: &[&str],
) -> Result<near_api::AccountId, Box<dyn std::error::Error + Send + Sync>> {
    let contract_id = deploy_contract(
        network_config,
        owner_id,
        owner_signer,
        V2_WASM_PATH,
        Some("new"),
        Some(json!({
            "owner_id": owner_id,
            "mpc_contract_id": "mpc-contract",
            "requires_tee": false,
            "attestation_expiration_time_ms": "100000"
        })),
        Some(format!("{name}.{owner_id}").parse()?),
    )
    .await?;
    for (method, args) in [
        ("approve_measurements", approve_measurements_default_args()),
        ("approve_ppids", default_ppids_json()),
        ("whitelist_agent_for_local", json!({ "account_id": agent_id })),
    ] {
        call_transaction(&contract_id, method, args, owner_id, owner_signer, network_config, None)
            .await?
            .assert_success();
    }
    call_transaction(
        &contract_id,
        "register_agent",
        json!({ "attestation": serde_json::to_value(create_mock_dstack_attestation()).unwrap() }),
        agent_id,
        agent_signer,
        network_config,
        Some(DEPOSIT_005_NEAR),
    )
    .await?
    .assert_success();
    for (i, key) in keys.iter().enumerate() {
        if i > 0 {
            call_transaction(&contract_id, "rotate_order_key", json!({}), owner_id, owner_signer, network_config, None)
                .await?
                .assert_success();
        }
        call_transaction(&contract_id, "set_order_public_key", json!({ "public_key": key }), agent_id, agent_signer, network_config, None)
            .await?
            .assert_success();
    }
    Ok(contract_id)
}

async fn upgrade(
    contract_id: &near_api::AccountId,
    owner_id: &near_api::AccountId,
    owner_signer: &std::sync::Arc<near_api::Signer>,
    network_config: &near_api::NetworkConfig,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut input = 20u64.to_le_bytes().to_vec();
    input.extend_from_slice(&std::fs::read(CONTRACT_WASM_PATH)?);
    call_transaction_raw(contract_id, "update_contract", input, owner_id, owner_signer, network_config)
        .await?
        .into_result()
        .map_err(|e| format!("update_contract with migrate failed: {e:?}"))?;
    sleep(Duration::from_millis(300)).await;
    Ok(())
}

/// Upgrades the code live on testnet (V2 layout, two published key versions, one agent) to the
/// current code, which adds prune_agent and unregister_agent but keeps the layout: migrate keeps
/// the state as it is. Also covers a V2 state whose only key is unpublished, which has the same
/// bytes as a V1 state with an empty key and must not be read as one.
#[tokio::test]
async fn test_update_contract_from_v2() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let sandbox = near_sandbox::Sandbox::start_sandbox().await?;
    let network_config = create_network_config(&sandbox);
    let (owner_id, owner_signer) = setup_genesis_account().await;
    let (agent_id, agent_signer) = create_user_account(&network_config, &owner_id, &owner_signer, "agent").await?;

    let live = v2_contract_with_agent(&network_config, &owner_id, &owner_signer, "live", &agent_id, &agent_signer, &[KEY_A, KEY_B]).await?;
    // The V2 code has no prune_agent.
    let missing = call_transaction(&live, "prune_agent", json!({ "account_id": agent_id }), &owner_id, &owner_signer, &network_config, None).await?;
    assert!(format!("{:?}", missing.into_result().expect_err("no such method in V2")).contains("MethodNotFound"));

    upgrade(&live, &owner_id, &owner_signer, &network_config).await?;
    let code: Data<u32> = call_view(&live, "get_order_key_version", json!({}), &network_config).await?;
    assert_eq!(code.data, 2, "the version survives");
    let keys: Data<Vec<serde_json::Value>> = call_view(&live, "get_order_public_keys", json!({}), &network_config).await?;
    assert_eq!(
        keys.data,
        vec![json!({ "version": 1, "public_key": KEY_A }), json!({ "version": 2, "public_key": KEY_B })]
    );
    let agents: Data<Vec<serde_json::Value>> = call_view(&live, "get_agents", json!({}), &network_config).await?;
    assert_eq!(agents.data.len(), 1, "the registered agent survives the upgrade");
    assert_eq!(agents.data[0]["validity"], json!("Valid"));
    // The upgraded contract keeps working: the agent still signs into its key slots, a second
    // upgrade to the same code is a no-op, and the new prune_agent refuses the valid agent.
    call_transaction(&live, "set_order_public_key", json!({ "public_key": KEY_B, "version": 2 }), &agent_id, &agent_signer, &network_config, None)
        .await?
        .assert_success();
    upgrade(&live, &owner_id, &owner_signer, &network_config).await?;
    let keys_again: Data<Vec<serde_json::Value>> = call_view(&live, "get_order_public_keys", json!({}), &network_config).await?;
    assert_eq!(keys_again.data, keys.data, "a second migrate changes nothing");
    let valid = call_transaction(&live, "prune_agent", json!({ "account_id": agent_id }), &owner_id, &owner_signer, &network_config, None).await?;
    assert!(format!("{:?}", valid.into_result().expect_err("valid agent")).contains("Agent is valid"));
    // After the owner removes the measurements anyone may prune it.
    call_transaction(&live, "remove_measurements", approve_measurements_default_args(), &owner_id, &owner_signer, &network_config, None)
        .await?
        .assert_success();
    let (stranger_id, stranger_signer) = create_user_account(&network_config, &owner_id, &owner_signer, "stranger").await?;
    call_transaction(&live, "prune_agent", json!({ "account_id": agent_id }), &stranger_id, &stranger_signer, &network_config, None)
        .await?
        .assert_success();
    let agents: Data<Vec<serde_json::Value>> = call_view(&live, "get_agents", json!({}), &network_config).await?;
    assert!(agents.data.is_empty());

    // A V2 state whose only version is unpublished keeps that version unpublished.
    let fresh = v2_contract_with_agent(&network_config, &owner_id, &owner_signer, "fresh", &agent_id, &agent_signer, &[]).await?;
    upgrade(&fresh, &owner_id, &owner_signer, &network_config).await?;
    let keys: Data<Vec<serde_json::Value>> = call_view(&fresh, "get_order_public_keys", json!({}), &network_config).await?;
    assert_eq!(keys.data, vec![json!({ "version": 1, "public_key": null })], "no empty key appears as version 1");
    call_transaction(&fresh, "set_order_public_key", json!({ "public_key": KEY_A }), &agent_id, &agent_signer, &network_config, None)
        .await?
        .assert_success();
    let current: Data<Option<String>> = call_view(&fresh, "get_order_public_key", json!({}), &network_config).await?;
    assert_eq!(current.data.as_deref(), Some(KEY_A));

    Ok(())
}
