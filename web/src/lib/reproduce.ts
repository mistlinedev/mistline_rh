// The dstack-mr recipe shown on /verify, built from tee.reproduced in the synced deployment data
// (written by `npm run measurements -- --record` in agent/), so the commands and the expected
// values follow the deployment. Also the MPC CKD key the measured compose pins (MAINNET.md M2).
import type { TeeMeasurements } from "./deployment.ts";

export type Rtmrs = TeeMeasurements["rtmrs"];

export interface Reproduced {
  dstackVersion: string;
  instanceType: string;
  cpu: number;
  memory: string;
  osImageUrl: string;
  osImageSha256: string;
  osImageHash: string;
  dstackMr: { repo: string; tag: string; commit: string };
  rustImage: string;
  verifierImage: string;
  flags: string[];
  rtmrs: Rtmrs;
  at: string;
}

const RTMR_NAMES = ["mrtd", "rtmr0", "rtmr1", "rtmr2"] as const;

/** Register names where the reproduced values differ from an approved set. */
export function rtmrsDiffer(reproduced: Rtmrs, approved: Rtmrs): string[] {
  return RTMR_NAMES.filter((name) => reproduced[name] !== approved[name]);
}

/** The agent contract whose approved set the commands read, and a NEAR RPC to read it from. */
export interface ApprovedSource {
  contractId: string;
  rpcUrl: string;
}

/** jq filter that keeps the four registers dstack-mr reproduces. */
export const RTMR_JQ = "{mrtd,rtmr0,rtmr1,rtmr2}";

/**
 * Shell commands (bash, curl, git, jq, Docker) that recompute the four registers from public
 * artifacts and, given the agent contract, read its approved set for comparison.
 */
export function reproduceCommands(r: Reproduced, approved?: ApprovedSource): string[] {
  const dir = `dstack-${r.dstackVersion}`;
  const tar = `${dir}.tar.gz`;
  return [
    "# 1. The dstack guest OS release the CVM boots",
    `curl -fLO ${r.osImageUrl}`,
    `echo "${r.osImageSha256}  ${tar}" | sha256sum -c`,
    `tar -xzf ${tar}`,
    `sha256sum ${dir}/sha256sum.txt   # os_image_hash ${r.osImageHash}`,
    `(cd ${dir} && sha256sum -c sha256sum.txt)`,
    `# 2. dstack-mr ${r.dstackMr.tag} built from source`,
    `git clone --depth 1 --branch ${r.dstackMr.tag} ${r.dstackMr.repo}`,
    `git -C dstack rev-parse HEAD   # ${r.dstackMr.commit}`,
    `docker run --rm -e RUSTUP_TOOLCHAIN=1.92.0 -e CARGO_TARGET_DIR=/tmp/t -v "$PWD/dstack:/src:ro" -v "$PWD/bin:/out" -w /src \\`,
    `  ${r.rustImage} \\`,
    `  sh -c 'cargo build --release --locked -p dstack-mr-cli && cp /tmp/t/release/dstack-mr /out/'`,
    `# 3. Measure ${r.instanceType} (${r.cpu} vCPU, ${r.memory}) inside the dstack verifier image, which has the QEMU build dstack-mr needs`,
    `docker run --rm -v "$PWD:/w:ro" -w /w --entrypoint /w/bin/dstack-mr \\`,
    `  ${r.verifierImage} \\`,
    `  measure -c ${r.cpu} -m ${r.memory} ${r.flags.join(" ")} --json ${dir}/metadata.json | jq '${RTMR_JQ}'`,
    ...(approved ? approvedSetCommands(approved) : []),
  ];
}

/** A NEAR RPC view call of get_approved_measurements, filtered to the same four registers. */
export function approvedSetCommands(a: ApprovedSource): string[] {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "query",
    params: { request_type: "call_function", finality: "final", account_id: a.contractId, method_name: "get_approved_measurements", args_base64: "e30=" },
  });
  return [
    `# 4. The approved sets on ${a.contractId}, to compare with the output above`,
    `curl -s ${a.rpcUrl} -H 'content-type: application/json' \\`,
    `  -d '${body}' \\`,
    `  | jq -r '.result.result | implode' | jq '.[].rtmrs | ${RTMR_JQ}'`,
  ];
}

/** MPC_CKD_PUBLIC_KEY from the measured docker compose, or undefined when the compose has none. */
export function pinnedMpcKey(dockerCompose: string): string | undefined {
  return /^\s*MPC_CKD_PUBLIC_KEY:\s*(bls12381g2:[1-9A-HJ-NP-Za-km-z]+)\s*$/m.exec(dockerCompose)?.[1];
}
