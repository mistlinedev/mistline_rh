#!/usr/bin/env bash
# Clones pinned Foundry dependencies into contracts/lib without git submodules.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p lib
clone() {
  local repo="$1" tag="$2" dir="$3"
  if [ -d "lib/$dir" ]; then echo "lib/$dir exists, skipping"; return; fi
  git clone -q --depth 1 --branch "$tag" "https://github.com/$repo.git" "lib/$dir"
  rm -rf "lib/$dir/.git"
}
clone foundry-rs/forge-std v1.17.0 forge-std
clone OpenZeppelin/openzeppelin-contracts v5.7.0 openzeppelin-contracts
# Test only: real Uniswap v3 pool code for local swap tests (compiled with solc 0.7.6).
clone Uniswap/v3-core v1.0.0 v3-core
