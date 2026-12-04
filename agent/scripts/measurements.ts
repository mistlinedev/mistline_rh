// Recomputes the approved TEE measurements with Phala's dstack-mr from public artifacts only
// (MAINNET.md M2), so the approval does not rest on Phala's API. Needs curl, git, tar and Docker.
//
//   npm run measurements                          download, build, measure, compare, print
//   npm run measurements -- --record              also write agentTee.reproduced for npm run sync and /verify
//   npm run measurements -- --record --no-chain   before an approve: record after the image, sha256sum
//                                                 and commit checks only, with no on-chain comparison
//   --network mainnet (or DEPLOYMENT_FILE)        another deployment file, read on its NEAR network
//
// Steps: download the official dstack guest OS release and check its tarball hash, its os_image_hash
// (sha256 of sha256sum.txt) and every file in sha256sum.txt. Clone dstack at the release tag and
// check the commit. Build dstack-mr from that source in the pinned Rust image. Run it inside the
// pinned dstack verifier image, which ships the dstack QEMU build dstack-mr needs for RTMR0. Compare
// the result with get_approved_measurements on the live agent contract (two NEAR RPCs that must
// agree) and with the deployment file, and hash the served app compose against the approved compose
// hash. Exits 1 on any difference. Work files go to MEASURE_DIR (default: the OS temp dir).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { deploymentNearNetwork, NEAR_NETWORKS } from "@veilstop/shared";

import { appComposeHash, checkSha256Sums, diffRtmrs, DSTACK_MR, parseRtmrs, recipeFor, RTMR_NAMES, RUST_IMAGE, VERIFIER_IMAGE, HOST_FLAGS, type Reproduced, type Rtmrs } from "./measurements-recipe.ts";
import { networkEnv, splitNetworkFlag } from "./tee-network.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const selected = { ...process.env, ...networkEnv(splitNetworkFlag(process.argv.slice(2)).network, process.env, ROOT) };
const DEPLOYMENT = selected.DEPLOYMENT_FILE || join(ROOT, "deployments", "robinhood-testnet.json");
const APP_COMPOSE = join(ROOT, "agent", "app-compose.tee.json");
const APP_COMPOSE_RAW = join(ROOT, "agent", "app-compose.tee.raw.json");
const d = JSON.parse(readFileSync(DEPLOYMENT, "utf8"));
// Two independent RPCs of the deployment's NEAR network that must agree.
const nearNet = NEAR_NETWORKS[deploymentNearNetwork(d, selected.NEAR_NETWORK)];
const NEAR_RPCS = [nearNet.rpcUrls[0], nearNet.archivalRpcUrl];
const record = process.argv.includes("--record");
// Pre-approval mode: the new CVM's set is not on chain yet, and the approve step compares the CVM's
// RTMRs with what this run records.
const noChain = process.argv.includes("--no-chain");

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const run = (cmd: string, args: string[], cwd?: string) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
/** Docker wants forward slashes in a Windows bind mount path. */
const mountPath = (p: string) => p.replace(/\\/g, "/");

async function nearView(contractId: string, method: string): Promise<unknown> {
  const answers: string[] = [];
  for (const url of NEAR_RPCS) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params: { request_type: "call_function", finality: "final", account_id: contractId, method_name: method, args_base64: "e30=" } }),
        signal: AbortSignal.timeout(20_000),
      });
      const json = (await res.json()) as { result?: { result?: number[]; block_height?: number } };
      if (!Array.isArray(json.result?.result)) throw new Error(JSON.stringify(json).slice(0, 200));
      answers.push(Buffer.from(json.result.result).toString("utf8"));
      console.log(`${method} read on ${url} at block ${json.result.block_height}`);
    } catch (error) {
      console.warn(`${method} on ${url} failed: ${error instanceof Error ? error.message : error}`);
    }
  }
  if (answers.length === 0) throw new Error(`no NEAR RPC answered ${method}`);
  if (new Set(answers).size > 1) throw new Error(`NEAR RPCs disagree on ${method}`);
  return JSON.parse(answers[0]);
}

function osImage(work: string, version: string, image: { url: string; tarSha256: string; osImageHash: string }): string {
  const tar = join(work, `dstack-${version}.tar.gz`);
  if (!existsSync(tar)) {
    console.log(`downloading ${image.url}`);
    // curl rather than fetch: it follows the release redirect and retries a slow CDN address.
    run("curl", ["-fsSL", "--retry", "3", "-o", `dstack-${version}.tar.gz.part`, image.url], work);
    renameSync(`${tar}.part`, tar);
  }
  const tarHash = sha256(readFileSync(tar));
  if (tarHash !== image.tarSha256) throw new Error(`${tar} hashes to ${tarHash}, the release lists ${image.tarSha256}`);
  run("tar", ["-xzf", `dstack-${version}.tar.gz`], work);
  const dir = join(work, `dstack-${version}`);
  const sums = readFileSync(join(dir, "sha256sum.txt"), "utf8");
  const osImageHash = sha256(sums);
  if (osImageHash !== image.osImageHash) throw new Error(`os_image_hash ${osImageHash}, expected ${image.osImageHash}`);
  const files = checkSha256Sums(sums, (file) => sha256(readFileSync(join(dir, file))));
  const meta = JSON.parse(readFileSync(join(dir, "metadata.json"), "utf8")) as { version: string; is_dev: boolean };
  if (meta.version !== version || meta.is_dev !== false) throw new Error(`metadata.json says version ${meta.version}, is_dev ${meta.is_dev}`);
  console.log(`OS image dstack-${version}: tarball ${tarHash}, os_image_hash ${osImageHash}, checked ${files.join(", ")}`);
  return dir;
}

function dstackMr(work: string): string {
  const src = join(work, "dstack");
  if (!existsSync(src)) run("git", ["clone", "--quiet", "--depth", "1", "--branch", DSTACK_MR.tag, DSTACK_MR.repo, src]);
  const head = run("git", ["-C", src, "rev-parse", "HEAD"]);
  if (head !== DSTACK_MR.commit) throw new Error(`dstack ${DSTACK_MR.tag} is at ${head}, expected ${DSTACK_MR.commit}`);
  const bin = join(work, "bin");
  mkdirSync(bin, { recursive: true });
  if (!existsSync(join(bin, "dstack-mr")) || process.argv.includes("--rebuild")) {
    console.log(`building dstack-mr ${DSTACK_MR.tag} (${head}) in ${RUST_IMAGE}`);
    // RUSTUP_TOOLCHAIN keeps rustup from fetching the extra targets of rust-toolchain.toml.
    run("docker", [
      "run", "--rm", "-e", "RUSTUP_TOOLCHAIN=1.92.0", "-e", "CARGO_TARGET_DIR=/tmp/target", "-e", "CARGO_NET_RETRY=10",
      // A named volume keeps the crate downloads for the next run.
      "-v", "mistline-cargo-registry:/usr/local/cargo/registry",
      "-v", `${mountPath(src)}:/src:ro`, "-v", `${mountPath(bin)}:/out`, "-w", "/src", RUST_IMAGE,
      "sh", "-c", "cargo build --release --locked -p dstack-mr-cli && cp /tmp/target/release/dstack-mr /out/",
    ]);
  }
  return join(bin, "dstack-mr");
}

const t = d.agentTee;
if (!t?.contractId || !t.dstackVersion || !t.instanceType) throw new Error("no agentTee contract, dstackVersion and instanceType in the deployment file");
const recipe = recipeFor(t.dstackVersion, t.instanceType);
const work = process.env.MEASURE_DIR ?? join(tmpdir(), "mistline-measurements");
mkdirSync(work, { recursive: true });

osImage(work, t.dstackVersion, recipe.image);
dstackMr(work);
console.log(`dstack-mr ${recipe.measureArgs.join(" ")} in ${VERIFIER_IMAGE}`);
const measured = parseRtmrs(run("docker", ["run", "--rm", "-v", `${mountPath(work)}:/w:ro`, "-w", "/w", "--entrypoint", "/w/bin/dstack-mr", VERIFIER_IMAGE, ...recipe.measureArgs]));

for (const name of RTMR_NAMES) console.log(`  ${name.padEnd(5)} ${measured[name]}`);
if (noChain) {
  console.log("--no-chain: the OS image, sha256sum.txt and the dstack commit checked out, no on-chain comparison");
} else {
  const approvedSets = (await nearView(t.contractId, "get_approved_measurements")) as Array<{ rtmrs: Rtmrs; app_compose_hash_payload: string }>;
  if (!Array.isArray(approvedSets) || approvedSets.length === 0) throw new Error("the agent contract has no approved measurements");
  const compose = appComposeHash(existsSync(APP_COMPOSE_RAW) ? readFileSync(APP_COMPOSE_RAW, "utf8") : undefined, readFileSync(APP_COMPOSE, "utf8"), sha256);
  if (!compose.verbatim) console.log("note: no agent/app-compose.tee.raw.json (written by the approve step), hashing agent/app-compose.tee.json re-serialised instead");
  const composeHash = compose.hash;

  let failed = false;
  for (const [i, set] of approvedSets.entries()) {
    const differ = diffRtmrs(measured, parseRtmrs(set.rtmrs));
    console.log(`approved set ${i + 1} (compose ${set.app_compose_hash_payload}): ${differ.length === 0 ? "all four registers reproduced" : `differs in ${differ.join(", ")}`}`);
    if (differ.length > 0) failed = true;
  }
  const fileDiffer = t.measurements ? diffRtmrs(measured, parseRtmrs(t.measurements.rtmrs)) : ["missing"];
  if (fileDiffer.length > 0) {
    console.log(`deployment file agentTee.measurements differs in ${fileDiffer.join(", ")}`);
    failed = true;
  }
  const composeOk = approvedSets.some((s) => s.app_compose_hash_payload === composeHash);
  console.log(`the app compose hashes to ${composeHash}: ${composeOk ? "an approved compose hash" : "NOT approved"}`);
  if (!composeOk) failed = true;
  if (failed) {
    console.error("measurements do not reproduce, nothing recorded");
    process.exit(1);
  }
}

if (record) {
  const reproduced: Reproduced = {
    dstackVersion: t.dstackVersion,
    instanceType: t.instanceType,
    cpu: recipe.shape.cpu,
    memory: recipe.shape.memory,
    osImageUrl: recipe.image.url,
    osImageSha256: recipe.image.tarSha256,
    osImageHash: recipe.image.osImageHash,
    dstackMr: { ...DSTACK_MR },
    rustImage: RUST_IMAGE,
    verifierImage: VERIFIER_IMAGE,
    flags: [...HOST_FLAGS],
    rtmrs: measured,
    at: new Date().toISOString(),
  };
  t.reproduced = reproduced;
  writeFileSync(DEPLOYMENT, `${JSON.stringify(d, null, 2)}\n`, "utf8");
  console.log("recorded agentTee.reproduced, run npm run sync in web/");
}
