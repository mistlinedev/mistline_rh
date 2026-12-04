// Unit tests for the owner withdrawals in src/withdraw.rs. The transaction vectors were produced with
// viem (serializeTransaction with type eip1559, then keccak256), so the contract hashes exactly what
// an EVM wallet library would sign.
use crate::withdraw::{parse_evm_address, plain_transfer_hash, plain_transfer_rlp};
use crate::*;
use near_sdk::json_types::U128;
use near_sdk::test_utils::{VMContextBuilder, accounts, get_logs};
use near_sdk::{AccountId, NearToken, testing_env};

const SEVEN_DAYS_MS: u64 = 7 * 24 * 3_600_000;
const ONE_YOCTO: NearToken = NearToken::from_yoctonear(1);
const TEN_NEAR: NearToken = NearToken::from_near(10);
const TO: &str = "0x2377e3732D16EBF9f0c907A5455815f21032b838";

fn context(predecessor: AccountId, deposit: NearToken) {
    let mut builder = VMContextBuilder::new();
    builder
        .current_account_id(accounts(0))
        .signer_account_id(predecessor.clone())
        .predecessor_account_id(predecessor)
        .attached_deposit(deposit)
        .account_balance(TEN_NEAR);
    testing_env!(builder.build());
}

/// Contract owned by accounts(3), so the contract account itself is not the owner.
fn contract() -> Contract {
    context(accounts(0), NearToken::from_yoctonear(0));
    Contract::new(false, U64::from(SEVEN_DAYS_MS), accounts(3), accounts(1))
}

fn bytes20(text: &str) -> [u8; 20] {
    parse_evm_address(text)
}

#[test]
fn hash_matches_viem_vectors() {
    context(accounts(0), NearToken::from_yoctonear(0));
    let cases: [(u64, u64, u128, u128, &str, u128, &str, &str); 3] = [
        (
            4663,
            5,
            1000,
            20_000_000,
            TO,
            1_234_567_890_123_456,
            "ee821237058203e88401312d00825208942377e3732d16ebf9f0c907a5455815f21032b838870462d53c8abac080c0",
            "d609d715bc41c5797762547e207e081e744a95a8a3b5eff6b87e65f0f91a2c45",
        ),
        (
            46630,
            0,
            0,
            100_000_000,
            "0x000000000000000000000000000000000000dEaD",
            1,
            "e582b62680808405f5e10082520894000000000000000000000000000000000000dead0180c0",
            "a259af1d73d1726e5bf0f60e81ea413be381a87d6ba14020625cf68c2a32ac45",
        ),
        (
            4663,
            1000,
            0,
            0,
            "0x0000000000000000000000000000000000000001",
            0,
            "e38212378203e880808252089400000000000000000000000000000000000000018080c0",
            "d775372a768638c4a55c0282185b7668b64e33517d5fca7c78d9162363e1d099",
        ),
    ];
    for (chain, nonce, prio, max, to, value, rlp, hash) in cases {
        assert_eq!(hex::encode(plain_transfer_rlp(chain, nonce, prio, max, 21_000, bytes20(to), value)), rlp);
        assert_eq!(hex::encode(plain_transfer_hash(chain, nonce, prio, max, 21_000, bytes20(to), value)), hash);
    }
}

// Audit F10-03: the gas limit is the owner's, so the signed transfer carries what the chain asks for.
// keccak256(serializeTransaction({ type: "eip1559", ... })) from viem, `to` is 0x11 repeated 20 times.
#[test]
fn transfer_hash_with_a_gas_limit_matches_viem() {
    let cases: [(u64, u64, u128, u128, u64, u128, &str); 3] = [
        (4663, 0, 0, 40_000_000, 21_915, 1, "7afd89b606eb6f8bc7da02b173b617cf3a5769f98c1c569bd7193137cf31e4f5"),
        (4663, 7, 0, 40_000_000, 50_000, 5_000_000_000_000_000, "1e883f676fa9da5db7b975fb1831c0374772515b362b7e5ada44e77dcc71f5f0"),
        (46630, 3, 1, 100_000_000, 21_000, 1, "c34570d777e62668c1b869383151a6eb0fb5936509ecd08f68ebb8a09a4527e7"),
    ];
    for (chain, nonce, prio, max, gas, value, hash) in cases {
        assert_eq!(hex::encode(plain_transfer_hash(chain, nonce, prio, max, gas, [0x11u8; 20], value)), hash);
    }
}

#[test]
fn eth_withdrawal_accepts_the_gas_bounds() {
    let mut c = contract();
    context(accounts(3), ONE_YOCTO);
    let _ = c.owner_withdraw_eth(U64(4663), U64(0), U128(0), U128(1), U64(21_000), TO.to_string(), U128(1));
    let _ = c.owner_withdraw_eth(U64(4663), U64(1), U128(0), U128(1), U64(50_000), TO.to_string(), U128(1));
    assert!(get_logs().iter().any(|l| l.contains("gas 50000")));
}

#[test]
#[should_panic(expected = "Gas limit must be between 21000 and 50000")]
fn eth_withdrawal_refuses_a_gas_limit_below_a_transfer() {
    let mut c = contract();
    context(accounts(3), ONE_YOCTO);
    let _ = c.owner_withdraw_eth(U64(4663), U64(0), U128(0), U128(1), U64(20_999), TO.to_string(), U128(1));
}

#[test]
#[should_panic(expected = "Gas limit must be between 21000 and 50000")]
fn eth_withdrawal_refuses_a_gas_limit_above_the_bound() {
    let mut c = contract();
    context(accounts(3), ONE_YOCTO);
    let _ = c.owner_withdraw_eth(U64(4663), U64(0), U128(0), U128(1), U64(50_001), TO.to_string(), U128(1));
}

#[test]
fn owner_can_request_an_eth_withdrawal() {
    let mut c = contract();
    context(accounts(3), ONE_YOCTO);
    let _ = c.owner_withdraw_eth(U64(4663), U64(5), U128(1000), U128(20_000_000), U64(21_915), TO.to_string(), U128(1_234_567_890_123_456));
    assert!(get_logs().iter().any(|l| l.contains("owner_withdraw_eth chain 4663")));
}

#[test]
#[should_panic(expected = "Caller is not the owner")]
fn eth_withdrawal_refuses_a_non_owner() {
    let mut c = contract();
    context(accounts(2), ONE_YOCTO);
    let _ = c.owner_withdraw_eth(U64(4663), U64(0), U128(0), U128(1), U64(21_915), TO.to_string(), U128(1));
}

#[test]
#[should_panic(expected = "Caller is not the owner")]
fn eth_withdrawal_refuses_the_contract_account_itself() {
    let mut c = contract();
    context(accounts(0), ONE_YOCTO);
    let _ = c.owner_withdraw_eth(U64(4663), U64(0), U128(0), U128(1), U64(21_915), TO.to_string(), U128(1));
}

#[test]
#[should_panic(expected = "Requires attached deposit of exactly 1 yoctoNEAR")]
fn eth_withdrawal_needs_one_yocto() {
    let mut c = contract();
    context(accounts(3), NearToken::from_yoctonear(0));
    let _ = c.owner_withdraw_eth(U64(4663), U64(0), U128(0), U128(1), U64(21_915), TO.to_string(), U128(1));
}

#[test]
#[should_panic(expected = "Chain must be Robinhood Chain mainnet or testnet")]
fn eth_withdrawal_refuses_another_chain() {
    let mut c = contract();
    context(accounts(3), ONE_YOCTO);
    let _ = c.owner_withdraw_eth(U64(1), U64(0), U128(0), U128(1), U64(21_915), TO.to_string(), U128(1));
}

#[test]
#[should_panic(expected = "Value must be above zero")]
fn eth_withdrawal_refuses_zero_value() {
    let mut c = contract();
    context(accounts(3), ONE_YOCTO);
    let _ = c.owner_withdraw_eth(U64(4663), U64(0), U128(0), U128(1), U64(21_915), TO.to_string(), U128(0));
}

#[test]
#[should_panic(expected = "Address must be 20 bytes")]
fn eth_withdrawal_refuses_a_short_address() {
    let mut c = contract();
    context(accounts(3), ONE_YOCTO);
    let _ = c.owner_withdraw_eth(U64(4663), U64(0), U128(0), U128(1), U64(21_915), "0x1234".to_string(), U128(1));
}

#[test]
#[should_panic(expected = "Address must not be zero")]
fn eth_withdrawal_refuses_the_zero_address() {
    let mut c = contract();
    context(accounts(3), ONE_YOCTO);
    let _ = c.owner_withdraw_eth(U64(4663), U64(0), U128(0), U128(1), U64(21_915), format!("0x{}", "0".repeat(40)), U128(1));
}

#[test]
fn eth_withdrawal_does_not_use_the_agent_signature_budget() {
    let mut c = contract();
    context(accounts(3), ONE_YOCTO);
    let _ = c.owner_withdraw_eth(U64(4663), U64(0), U128(0), U128(1), U64(21_915), TO.to_string(), U128(1));
    assert_eq!(c.get_signature_budget().used, 0);
}

#[test]
fn owner_can_withdraw_free_near() {
    let mut c = contract();
    context(accounts(3), ONE_YOCTO);
    let _ = c.owner_withdraw_near(U128(NearToken::from_near(1).as_yoctonear()));
    assert!(get_logs().iter().any(|l| l.contains("owner_withdraw_near")));
}

#[test]
#[should_panic(expected = "Amount is above the balance not locked for storage")]
fn near_withdrawal_keeps_the_storage_stake() {
    let mut c = contract();
    context(accounts(3), ONE_YOCTO);
    let _ = c.owner_withdraw_near(U128(TEN_NEAR.as_yoctonear()));
}

#[test]
#[should_panic(expected = "Caller is not the owner")]
fn near_withdrawal_refuses_a_non_owner() {
    let mut c = contract();
    context(accounts(2), ONE_YOCTO);
    let _ = c.owner_withdraw_near(U128(1));
}

#[test]
#[should_panic(expected = "Requires attached deposit of exactly 1 yoctoNEAR")]
fn near_withdrawal_needs_one_yocto() {
    let mut c = contract();
    context(accounts(3), NearToken::from_yoctonear(2));
    let _ = c.owner_withdraw_near(U128(1));
}

#[test]
#[should_panic(expected = "Amount must be above zero")]
fn near_withdrawal_refuses_zero() {
    let mut c = contract();
    context(accounts(3), ONE_YOCTO);
    let _ = c.owner_withdraw_near(U128(0));
}
