use crate::*;

#[derive(Debug, Serialize)]
pub enum Payload {
    Ecdsa(String),
    Eddsa(String),
}

#[derive(Debug, Serialize)]
pub struct SignRequest {
    pub payload_v2: Payload,
    pub path: String,
    pub domain_id: u64,
}

// Veilstop: confidential key derivation request, publicly verifiable form (pk1 = a·G1, pk2 = a·G2).
#[derive(Debug, Serialize)]
pub struct CkdAppPublicKeyPv {
    pub pk1: String,
    pub pk2: String,
}

#[derive(Debug, Serialize)]
pub enum CkdAppPublicKey {
    AppPublicKeyPV(CkdAppPublicKeyPv),
}

#[derive(Debug, Serialize)]
pub struct CkdRequest {
    pub derivation_path: String,
    pub app_public_key: CkdAppPublicKey,
    pub domain_id: u64,
}

#[allow(dead_code)]
#[ext_contract(mpc_contract)]
trait MPCContract {
    fn sign(&self, request: SignRequest);
    fn request_app_private_key(&self, request: CkdRequest);
}

const GAS: Gas = Gas::from_tgas(15);
const ATTACHED_DEPOSIT: NearToken = NearToken::from_yoctonear(1);

impl Contract {
    pub(crate) fn internal_request_signature(
        &self,
        path: String,
        payload: String,
        key_type: String,
    ) -> Promise {
        // Convert the payload to the correct type
        let (payload_v2, domain_id) = match key_type.as_str() {
            "Ecdsa" => (Payload::Ecdsa(payload), 0),
            "Eddsa" => (Payload::Eddsa(payload), 1),
            _ => {
                panic!("Invalid key type");
            }
        };

        // Create the request
        let request = SignRequest {
            payload_v2,
            path,
            domain_id,
        };

        // Call the sign function on the MPC contract
        mpc_contract::ext(self.mpc_contract_id.clone())
            .with_static_gas(GAS)
            .with_attached_deposit(ATTACHED_DEPOSIT)
            .sign(request)
    }

    // Veilstop: asks the MPC network for the confidential key of this contract account and path,
    // encrypted to the caller's ephemeral key. The secret depends only on the contract account and
    // the path, so every approved agent build receives the same order key.
    pub(crate) fn internal_request_app_private_key(
        &self,
        derivation_path: String,
        pk1: String,
        pk2: String,
        domain_id: u64,
    ) -> Promise {
        let request = CkdRequest {
            derivation_path,
            app_public_key: CkdAppPublicKey::AppPublicKeyPV(CkdAppPublicKeyPv { pk1, pk2 }),
            domain_id,
        };
        mpc_contract::ext(self.mpc_contract_id.clone())
            .with_static_gas(GAS)
            .with_attached_deposit(ATTACHED_DEPOSIT)
            .request_app_private_key(request)
    }
}
