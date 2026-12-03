// Sandbox tests for prune_agent (anyone removes an agent the contract no longer accepts, audit F-05)
// and unregister_agent (an agent removes itself and gets its storage deposit back).
mod helpers;

use helpers::*;
use near_api::{Account, Data};
use serde_json::json;
use shade_attestation::attestation::create_mock_dstack_attestation;
use tokio::time::{Duration, sleep};

type TestResult = Result<(), Box<dyn std::error::Error + Send + Sync>>;

/// Local-mode contract whose attestations last `expiration_ms`, with default measurements and PPID.
async fn deploy_with_expiration(
    network_config: &near_api::NetworkConfig,
    owner_id: &near_api::AccountId,
    owner_signer: &std::sync::Arc<near_api::Signer>,
    expiration_ms: &str,
) -> Result<near_api::AccountId, Box<dyn std::error::Error + Send + Sync>> {
    let contract_id = deploy_contract(
        network_config,
        owner_id,
        owner_signer,
        CONTRACT_WASM_PATH,
        Some("new"),
        Some(json!({
            "owner_id": owner_id,
            "mpc_contract_id": "mpc-contract",
            "requires_tee": false,
            "attestation_expiration_time_ms": expiration_ms
        })),
        None,
    )
    .await?;
    for (method, args) in [
        ("approve_measurements", approve_measurements_default_args()),
        ("approve_ppids", default_ppids_json()),
    ] {
        call_transaction(&contract_id, method, args, owner_id, owner_signer, network_config, None)
            .await?
            .assert_success();
    }
    Ok(contract_id)
}

async fn register(
    contract_id: &near_api::AccountId,
    owner_id: &near_api::AccountId,
    owner_signer: &std::sync::Arc<near_api::Signer>,
    agent_id: &near_api::AccountId,
    agent_signer: &std::sync::Arc<near_api::Signer>,
    network_config: &near_api::NetworkConfig,
) -> TestResult {
    call_transaction(
        contract_id,
        "whitelist_agent_for_local",
        json!({ "account_id": agent_id }),
        owner_id,
        owner_signer,
        network_config,
        None,
    )
    .await?
    .assert_success();
    call_transaction(
        contract_id,
        "register_agent",
        json!({ "attestation": serde_json::to_value(create_mock_dstack_attestation()).unwrap() }),
        agent_id,
        agent_signer,
        network_config,
        Some(DEPOSIT_005_NEAR),
    )
    .await?
    .assert_success();
    Ok(())
}

async fn agent_count(contract_id: &near_api::AccountId, network_config: &near_api::NetworkConfig) -> Result<usize, Box<dyn std::error::Error + Send + Sync>> {
    let agents: Data<Vec<serde_json::Value>> = call_view(contract_id, "get_agents", json!({}), network_config).await?;
    Ok(agents.data.len())
}

async fn balance_yocto(account_id: &near_api::AccountId, network_config: &near_api::NetworkConfig) -> Result<u128, Box<dyn std::error::Error + Send + Sync>> {
    let view = Account(account_id.clone()).view().fetch_from(network_config).await?;
    Ok(view.data.amount.as_yoctonear())
}

/// A stranger cannot prune a valid agent, but can once its attestation has run out. The deposit
/// stays in the contract and the event names the reason.
#[tokio::test]
async fn test_prune_expired_agent_by_anyone() -> TestResult {
    let sandbox = near_sandbox::Sandbox::start_sandbox().await?;
    let network_config = create_network_config(&sandbox);
    let (owner_id, owner_signer) = setup_genesis_account().await;
    let contract_id = deploy_with_expiration(&network_config, &owner_id, &owner_signer, "4000").await?;
    let (agent_id, agent_signer) = create_user_account(&network_config, &owner_id, &owner_signer, "agent").await?;
    let (stranger_id, stranger_signer) = create_user_account(&network_config, &owner_id, &owner_signer, "stranger").await?;
    register(&contract_id, &owner_id, &owner_signer, &agent_id, &agent_signer, &network_config).await?;

    let early = call_transaction(&contract_id, "prune_agent", json!({ "account_id": agent_id }), &stranger_id, &stranger_signer, &network_config, None).await?;
    let error = format!("{:?}", early.into_result().expect_err("a valid agent cannot be pruned"));
    assert!(error.contains("Agent is valid"), "{error}");
    assert_eq!(agent_count(&contract_id, &network_config).await?, 1);

    sleep(Duration::from_millis(6000)).await;
    let contract_before = balance_yocto(&contract_id, &network_config).await?;
    let pruned = call_transaction(&contract_id, "prune_agent", json!({ "account_id": agent_id }), &stranger_id, &stranger_signer, &network_config, None).await?;
    let events = extract_event_logs(&pruned)?;
    let reasons: Vec<String> = pruned.into_result().expect("prune of an expired agent succeeds").json()?;
    assert_eq!(reasons, vec!["ExpiredAttestation".to_string()]);
    assert!(
        events.iter().any(|e| e["event"] == "agent_removed" && e["data"][0]["reasons"] == json!(["ExpiredAttestation"])),
        "agent_removed event with the reason: {events:?}"
    );
    assert_eq!(agent_count(&contract_id, &network_config).await?, 0);
    // No refund left the contract: its balance only grew (gas rewards), the deposit stays.
    assert!(balance_yocto(&contract_id, &network_config).await? >= contract_before);

    // Pruning twice fails cleanly.
    let again = call_transaction(&contract_id, "prune_agent", json!({ "account_id": agent_id }), &stranger_id, &stranger_signer, &network_config, None).await?;
    assert!(format!("{:?}", again.into_result().expect_err("already gone")).contains("Agent not registered"));
    Ok(())
}

/// The owner removing the approved measurements makes the agent Invalid at once, and anyone may
/// then prune it without waiting for the attestation to run out.
#[tokio::test]
async fn test_prune_agent_with_removed_measurements() -> TestResult {
    let sandbox = near_sandbox::Sandbox::start_sandbox().await?;
    let network_config = create_network_config(&sandbox);
    let (owner_id, owner_signer) = setup_genesis_account().await;
    let contract_id = deploy_with_expiration(&network_config, &owner_id, &owner_signer, "100000").await?;
    let (agent_id, agent_signer) = create_user_account(&network_config, &owner_id, &owner_signer, "agent").await?;
    let (stranger_id, stranger_signer) = create_user_account(&network_config, &owner_id, &owner_signer, "stranger").await?;
    register(&contract_id, &owner_id, &owner_signer, &agent_id, &agent_signer, &network_config).await?;
    call_transaction(&contract_id, "remove_measurements", approve_measurements_default_args(), &owner_id, &owner_signer, &network_config, None)
        .await?
        .assert_success();

    let pruned = call_transaction(&contract_id, "prune_agent", json!({ "account_id": agent_id }), &stranger_id, &stranger_signer, &network_config, None).await?;
    let reasons: Vec<String> = pruned.into_result().expect("prune of an invalid agent succeeds").json()?;
    assert_eq!(reasons, vec!["InvalidMeasurements".to_string()]);
    assert_eq!(agent_count(&contract_id, &network_config).await?, 0);
    Ok(())
}

/// An agent removes itself and gets the registration deposit back, minus the gas of the call.
#[tokio::test]
async fn test_unregister_agent_refunds_the_deposit() -> TestResult {
    let sandbox = near_sandbox::Sandbox::start_sandbox().await?;
    let network_config = create_network_config(&sandbox);
    let (owner_id, owner_signer) = setup_genesis_account().await;
    let contract_id = deploy_with_expiration(&network_config, &owner_id, &owner_signer, "100000").await?;
    let (agent_id, agent_signer) = create_user_account(&network_config, &owner_id, &owner_signer, "agent").await?;
    let (stranger_id, stranger_signer) = create_user_account(&network_config, &owner_id, &owner_signer, "stranger").await?;
    register(&contract_id, &owner_id, &owner_signer, &agent_id, &agent_signer, &network_config).await?;

    // Only the agent itself can unregister.
    let foreign = call_transaction(&contract_id, "unregister_agent", json!({}), &stranger_id, &stranger_signer, &network_config, None).await?;
    assert!(format!("{:?}", foreign.into_result().expect_err("not registered")).contains("Agent not registered"));
    assert_eq!(agent_count(&contract_id, &network_config).await?, 1);

    let before = balance_yocto(&agent_id, &network_config).await?;
    let result = call_transaction(&contract_id, "unregister_agent", json!({}), &agent_id, &agent_signer, &network_config, None).await?;
    let events = extract_event_logs(&result)?;
    result.into_result().expect("unregister succeeds");
    sleep(Duration::from_millis(500)).await;
    let after = balance_yocto(&agent_id, &network_config).await?;
    assert_eq!(agent_count(&contract_id, &network_config).await?, 0);
    assert!(events.iter().any(|e| e["event"] == "agent_removed" && e["data"][0]["reasons"] == json!(["SelfRemoval"])));
    // 0.00486 NEAR back, the call itself burns well under 0.001 NEAR.
    let refund = 4_860_000_000_000_000_000_000u128;
    assert!(after > before + refund - 1_000_000_000_000_000_000_000, "balance {before} to {after}");
    assert!(after < before + refund, "never more than the refund");
    Ok(())
}
