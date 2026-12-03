#!/usr/bin/env bash
# Reproducible build of the agent contract: the committed source of one git revision, built in the
# pinned cargo-near image, so anyone can rebuild it and compare the hash with the deployed code
# (NEAR's view_account code_hash is the bs58 of the wasm's sha256).
#   bash near-agent-contract/scripts/build-reproducible.sh [revision]   (default HEAD)
# Writes build/veilstop_agent_contract.wasm and prints its sha256 in hex and bs58.
set -euo pipefail

REV="${1:-HEAD}"
IMAGE="sourcescan/cargo-near:0.19.0-rust-1.86.0@sha256:772638e343baeeea24e49062c7d424274f3441452cc06ce97fc4e5695b19fecc"
# Git Bash on Windows: native git, docker and node need native paths, not /c/... ones.
native() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }
HERE="$(native "$(cd "$(dirname "$0")/.." && pwd)")"
ROOT="$(git -C "$HERE" rev-parse --show-toplevel)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Only committed files, never the working tree.
git -C "$ROOT" archive "$REV" near-agent-contract | tar -x -C "$WORK"
MOUNT="$(native "$WORK")"
docker run --rm -v "$MOUNT/near-agent-contract:/home/near/code" -w /home/near/code "$IMAGE" \
  cargo near build non-reproducible-wasm --locked --no-abi

mkdir -p "$HERE/build"
cp "$WORK/near-agent-contract/target/near/veilstop_agent_contract.wasm" "$HERE/build/"
node -e '
const { createHash } = require("node:crypto");
const wasm = require("node:fs").readFileSync(process.argv[1]);
const hash = createHash("sha256").update(wasm).digest();
const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
let n = BigInt("0x" + hash.toString("hex")), s = "";
while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
console.log(`revision ${process.argv[2]}, ${wasm.length} bytes, sha256 ${hash.toString("hex")}, code_hash ${s}`);
' "$HERE/build/veilstop_agent_contract.wasm" "$(git -C "$ROOT" rev-parse "$REV")"
