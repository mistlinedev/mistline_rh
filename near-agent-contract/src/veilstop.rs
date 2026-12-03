// Veilstop agent-gated functions. Replaces the template's your_functions.rs.
use crate::*;
use near_sdk::PromiseOrValue;

/// Derivation path of the only EVM key the agent signs with.
pub const ROBINHOOD_SIGNING_PATH: &str = "veilstop-robinhood-1";
/// Derivation path of version `v` of the confidential order key. Version 1 is the path every key
/// before rotation existed used, so a migrated contract keeps deriving the same first key.
pub fn order_key_path(version: u32) -> String {
    format!("veilstop/order-key/v{version}")
}
/// Most order key versions a contract can ever have. Each rotation adds one.
pub const MAX_ORDER_KEY_VERSIONS: u32 = 64;
/// MPC domain for confidential key derivation (BLS12-381).
pub const CKD_DOMAIN_ID: u64 = 2;
/// Upper bound on signatures per one hour window, which caps how much gas a misbehaving agent can burn.
pub const MAX_SIGNATURES_PER_HOUR: u32 = 120;
const HOUR_MS: u64 = 3_600_000;

/// One order key version and its public key.
#[near(serializers = [json])]
pub struct OrderKeyView {
    pub version: u32,
    pub public_key: Option<String>,
}

/// Signing budget of the current window.
#[near(serializers = [json])]
pub struct SignatureBudget {
    pub window_start_ms: U64,
    pub used: u32,
    pub max: u32,
}

#[near]
impl Contract {
    /// Requests an ECDSA signature for a Robinhood Chain transaction hash (32 bytes, hex).
    /// Only a valid agent may call it. The derivation path and key type are fixed, so the agent can
    /// only ever sign with one EVM address, and the number of signatures per hour is capped.
    /// The contract only sees the hash, so order parameters never appear on NEAR.
    pub fn request_signature(&mut self, payload: String) -> Promise {
        if let Some(failure_promise) = self.require_valid_agent() {
            return failure_promise;
        }
        require!(
            payload.len() == 64 && payload.chars().all(|c| c.is_ascii_hexdigit()),
            "Payload must be a 32 byte hex hash without 0x"
        );
        self.consume_signature_budget();
        self.internal_request_signature(ROBINHOOD_SIGNING_PATH.to_string(), payload, "Ecdsa".to_string())
    }

    /// Requests version `version` of the confidential order key (the current one when omitted) from
    /// the MPC network, encrypted to the agent's ephemeral BLS12-381 key pair (pk1 = a·G1, pk2 = a·G2,
    /// NEAR `bls12381g1:` and `bls12381g2:` strings). Only a valid agent may call it. Older versions
    /// stay available so the agent can still open orders sealed before a rotation.
    /// The MPC response returns to the caller's transaction.
    pub fn request_order_key(&mut self, pk1: String, pk2: String, version: Option<u32>) -> Promise {
        if let Some(failure_promise) = self.require_valid_agent() {
            return failure_promise;
        }
        require!(pk1.starts_with("bls12381g1:"), "pk1 must be a bls12381g1 key");
        require!(pk2.starts_with("bls12381g2:"), "pk2 must be a bls12381g2 key");
        let version = self.checked_key_version(version);
        self.internal_request_app_private_key(order_key_path(version), pk1, pk2, CKD_DOMAIN_ID)
    }

    /// Publishes the X25519 public key of order key version `version` (the current one when
    /// omitted). Only a valid agent may call it. Each version is set once: every approved agent
    /// derives the same key for a version from CKD, so a later call with the same key is accepted as
    /// a no-op and a different key is rejected.
    pub fn set_order_public_key(&mut self, public_key: String, version: Option<u32>) -> PromiseOrValue<bool> {
        if let Some(failure_promise) = self.require_valid_agent() {
            return PromiseOrValue::Promise(failure_promise);
        }
        require!(
            public_key.len() == 66
                && public_key.starts_with("0x")
                && public_key[2..].chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
            "Public key must be 32 bytes of lowercase 0x hex"
        );
        let version = self.checked_key_version(version);
        let slot = &mut self.order_public_keys[(version - 1) as usize];
        match slot {
            Some(existing) => {
                require!(existing == &public_key, "Order public key already set to a different value");
            }
            None => {
                log!("order_public_key v{} set to {}", version, public_key);
                *slot = Some(public_key);
            }
        }
        PromiseOrValue::Value(true)
    }

    /// Moves browsers to a new order key version. Owner only. The new version has no public key
    /// until a valid agent derives and publishes it, so the app refuses to seal new orders in that
    /// window, while the agent keeps every older version to open the orders sealed before.
    /// Rotate whenever a measurement is removed for a security reason (audit F-08).
    pub fn rotate_order_key(&mut self) -> u32 {
        self.require_owner();
        let next = self.order_key_version() + 1;
        require!(next <= MAX_ORDER_KEY_VERSIONS, "Order key version limit reached");
        self.order_public_keys.push(None);
        Event::OrderKeyRotated { version: next }.emit();
        next
    }

    /// The current order key version, the one browsers encrypt to.
    pub fn get_order_key_version(&self) -> u32 {
        self.order_key_version()
    }

    /// The X25519 public key of the current order key version, or null before an agent published it.
    pub fn get_order_public_key(&self) -> Option<String> {
        self.order_public_keys.last().cloned().flatten()
    }

    /// Every order key version with its public key (null when not published), oldest first.
    pub fn get_order_public_keys(&self) -> Vec<OrderKeyView> {
        self.order_public_keys
            .iter()
            .enumerate()
            .map(|(i, key)| OrderKeyView { version: i as u32 + 1, public_key: key.clone() })
            .collect()
    }

    /// Signatures used in the current window and the cap.
    pub fn get_signature_budget(&self) -> SignatureBudget {
        let now = block_timestamp_ms();
        let used = if now.saturating_sub(self.sign_window_start_ms) >= HOUR_MS {
            0
        } else {
            self.sign_count_in_window
        };
        SignatureBudget {
            window_start_ms: U64::from(self.sign_window_start_ms),
            used,
            max: MAX_SIGNATURES_PER_HOUR,
        }
    }
}

impl Contract {
    pub(crate) fn order_key_version(&self) -> u32 {
        self.order_public_keys.len() as u32
    }

    /// The requested key version, or the current one. Panics outside 1 to current.
    pub(crate) fn checked_key_version(&self, version: Option<u32>) -> u32 {
        let current = self.order_key_version();
        let version = version.unwrap_or(current);
        require!(version >= 1 && version <= current, "Unknown order key version");
        version
    }

    pub(crate) fn consume_signature_budget(&mut self) {
        let now = block_timestamp_ms();
        if now.saturating_sub(self.sign_window_start_ms) >= HOUR_MS {
            self.sign_window_start_ms = now;
            self.sign_count_in_window = 0;
        }
        require!(
            self.sign_count_in_window < MAX_SIGNATURES_PER_HOUR,
            "Signature budget for this hour is used up"
        );
        self.sign_count_in_window += 1;
    }
}
