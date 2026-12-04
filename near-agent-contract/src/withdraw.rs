// Owner withdrawals. On mainnet the contract account keeps no full access key, so nobody can ask the
// MPC network for a signature or an order key outside this contract. These two functions are the
// only ways left to move the NEAR this account holds and the ETH at the agent's derived address, and
// neither can do anything else: the NEAR goes to the owner, and the ETH leaves in a plain transfer
// the contract builds itself (no calldata, so it can never call the escrow or any other contract).
use crate::veilstop::ROBINHOOD_SIGNING_PATH;
use crate::*;
use near_sdk::json_types::U128;

/// Robinhood Chain mainnet.
pub const ROBINHOOD_MAINNET_CHAIN_ID: u64 = 4663;
/// Robinhood Chain testnet.
pub const ROBINHOOD_TESTNET_CHAIN_ID: u64 = 46630;
/// Lowest gas limit of the withdrawal transaction: the intrinsic gas of a plain transfer.
pub const MIN_PLAIN_TRANSFER_GAS: u64 = 21_000;
/// Highest gas limit of the withdrawal transaction (audit F10-03). Robinhood Chain is an Arbitrum
/// Orbit chain, where the gas limit also pays for posting the transaction to the parent chain (a plain
/// transfer on chain 4663 estimated 21915 on 2026-12-04), so the owner passes the chain's estimate.
/// The bound leaves room for that part to grow about thirty times. What keeps the transaction a plain
/// transfer is the empty calldata, not the gas: with no calldata no contract function can be reached,
/// and the bound only limits the fee one signature can spend and the gas a recipient's receive hook
/// may use.
pub const MAX_PLAIN_TRANSFER_GAS: u64 = 50_000;

#[near]
impl Contract {
    /// Sends `amount` yoctoNEAR from this contract account to the owner. Only the owner may call it,
    /// with exactly 1 yoctoNEAR attached, which needs a full access key of the owner account. The
    /// part of the balance that pays for the contract's storage cannot be withdrawn.
    #[payable]
    pub fn owner_withdraw_near(&mut self, amount: U128) -> Promise {
        self.require_owner();
        near_sdk::assert_one_yocto();
        let amount = NearToken::from_yoctonear(amount.0);
        require!(!amount.is_zero(), "Amount must be above zero");
        let locked = env::storage_byte_cost().saturating_mul(env::storage_usage() as u128);
        let free = env::account_balance().saturating_sub(locked);
        require!(amount <= free, "Amount is above the balance not locked for storage");
        log!("owner_withdraw_near {} yoctoNEAR to {}", amount.as_yoctonear(), self.owner_id);
        Promise::new(self.owner_id.clone()).transfer(amount)
    }

    /// Requests the MPC signature of a plain ETH transfer out of the agent's Robinhood Chain address
    /// (EIP-1559, the gas limit the owner passes within 21000 to 50000, no calldata, empty access list). Only the owner may call it, with
    /// exactly 1 yoctoNEAR attached. The contract builds and hashes the transaction itself, so the
    /// signature can only ever authorise this transfer. The signature returns to the caller, who
    /// assembles the signed transaction from the same fields and broadcasts it.
    #[payable]
    pub fn owner_withdraw_eth(
        &mut self,
        chain_id: U64,
        nonce: U64,
        max_priority_fee_per_gas: U128,
        max_fee_per_gas: U128,
        gas_limit: U64,
        to: String,
        value: U128,
    ) -> Promise {
        self.require_owner();
        near_sdk::assert_one_yocto();
        let chain_id: u64 = chain_id.into();
        require!(
            chain_id == ROBINHOOD_MAINNET_CHAIN_ID || chain_id == ROBINHOOD_TESTNET_CHAIN_ID,
            "Chain must be Robinhood Chain mainnet or testnet"
        );
        require!(value.0 > 0, "Value must be above zero");
        let gas_limit: u64 = gas_limit.into();
        require!(
            (MIN_PLAIN_TRANSFER_GAS..=MAX_PLAIN_TRANSFER_GAS).contains(&gas_limit),
            "Gas limit must be between 21000 and 50000"
        );
        let to = parse_evm_address(&to);
        let hash = plain_transfer_hash(
            chain_id,
            nonce.into(),
            max_priority_fee_per_gas.0,
            max_fee_per_gas.0,
            gas_limit,
            to,
            value.0,
        );
        log!("owner_withdraw_eth chain {} to 0x{} value {} gas {}", chain_id, hex::encode(to), value.0, gas_limit);
        self.internal_request_signature(ROBINHOOD_SIGNING_PATH.to_string(), hex::encode(hash), "Ecdsa".to_string())
    }
}

/// Parses a 0x-prefixed 20 byte hex address. Panics on anything else.
pub fn parse_evm_address(text: &str) -> [u8; 20] {
    let hex_part = text.strip_prefix("0x").unwrap_or_else(|| env::panic_str("Address must start with 0x"));
    require!(hex_part.len() == 40, "Address must be 20 bytes");
    let bytes = hex::decode(hex_part).unwrap_or_else(|_| env::panic_str("Address must be hex"));
    let mut out = [0u8; 20];
    out.copy_from_slice(&bytes);
    require!(out != [0u8; 20], "Address must not be zero");
    out
}

/// keccak256 of the EIP-1559 signing payload `0x02 || rlp([chainId, nonce, maxPriorityFeePerGas,
/// maxFeePerGas, gasLimit, to, value, "", []])`.
pub fn plain_transfer_hash(
    chain_id: u64,
    nonce: u64,
    max_priority_fee_per_gas: u128,
    max_fee_per_gas: u128,
    gas_limit: u64,
    to: [u8; 20],
    value: u128,
) -> [u8; 32] {
    let mut payload = vec![0x02u8];
    payload.extend(plain_transfer_rlp(chain_id, nonce, max_priority_fee_per_gas, max_fee_per_gas, gas_limit, to, value));
    env::keccak256_array(&payload)
}

/// The RLP list of the unsigned plain transfer, without the type byte.
pub fn plain_transfer_rlp(
    chain_id: u64,
    nonce: u64,
    max_priority_fee_per_gas: u128,
    max_fee_per_gas: u128,
    gas_limit: u64,
    to: [u8; 20],
    value: u128,
) -> Vec<u8> {
    rlp_list(&[
        rlp_uint(chain_id as u128),
        rlp_uint(nonce as u128),
        rlp_uint(max_priority_fee_per_gas),
        rlp_uint(max_fee_per_gas),
        rlp_uint(gas_limit as u128),
        rlp_bytes(&to),
        rlp_uint(value),
        rlp_bytes(&[]),
        rlp_list(&[]),
    ])
}

fn rlp_uint(v: u128) -> Vec<u8> {
    if v == 0 {
        return vec![0x80];
    }
    let bytes = v.to_be_bytes();
    let start = bytes.iter().position(|b| *b != 0).unwrap_or(bytes.len());
    rlp_bytes(&bytes[start..])
}

fn rlp_bytes(b: &[u8]) -> Vec<u8> {
    if b.len() == 1 && b[0] < 0x80 {
        return b.to_vec();
    }
    let mut out = rlp_length(b.len(), 0x80);
    out.extend_from_slice(b);
    out
}

fn rlp_list(items: &[Vec<u8>]) -> Vec<u8> {
    let body: Vec<u8> = items.concat();
    let mut out = rlp_length(body.len(), 0xc0);
    out.extend(body);
    out
}

fn rlp_length(len: usize, offset: u8) -> Vec<u8> {
    if len < 56 {
        return vec![offset + len as u8];
    }
    let bytes = (len as u64).to_be_bytes();
    let start = bytes.iter().position(|b| *b != 0).unwrap_or(bytes.len());
    let mut out = vec![offset + 55 + (bytes.len() - start) as u8];
    out.extend_from_slice(&bytes[start..]);
    out
}
