#!/usr/bin/env bash
# Encrypted backup of every secret the testnet operation needs, so the setup survives the loss of
# the machine that holds them. The bundle holds the env files of the repo (escrow owner key, NEAR
# sponsor key, Phala, Docker Hub, Supabase and NEAR AI keys) and ~/.near-credentials/testnet and mainnet (the
# owner of the agent contract and the contract account itself). Code and deployments live in git.
#
#   bash ops/scripts/backup-keys.sh            encrypt, then copy to the VPS (ssh alias vps)
#   bash ops/scripts/backup-keys.sh --no-upload
#
# The passphrase is typed at the openssl prompt and never stored. Without it the file is useless,
# so keep it somewhere other than this machine (paper or a password manager). Restore with
# ops/scripts/restore-keys.sh. AES-256-CBC with PBKDF2 (SHA-256, 1,000,000 rounds) works the same on
# OpenSSL 1.1.1 and later. BACKUP_PASS is read only by the round trip test and must not be used for
# a real backup.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
creds="${NEAR_CREDENTIALS_DIR:-$HOME/.near-credentials}"
out_dir="${BACKUP_DIR:-$repo/.local/backup}"
remote="${BACKUP_REMOTE:-vps}"
remote_dir="${BACKUP_REMOTE_DIR:-backups/mistline}"
upload=1
[ "${1:-}" = "--no-upload" ] && upload=0

stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/mistline-keys/repo" "$stage/mistline-keys/near-credentials"

count=0
# .local/rollout-secrets.env holds the edge token, the prune token and the edge HMAC key (only their
# digests are in the database), .local/tee.env the TEE deploy settings, .local/mainnet-deployer.key the
# mainnet escrow deploy key, .local/mainnet-accounts.json the NEAR mainnet account roles.
for f in ops/.env agent/.env contracts/.env web/.env.local web/.dev.vars .local/rollout-secrets.env .local/tee.env .local/mainnet-deployer.key .local/mainnet-accounts.json; do
  if [ -f "$repo/$f" ]; then
    mkdir -p "$stage/mistline-keys/repo/$(dirname "$f")"
    cp "$repo/$f" "$stage/mistline-keys/repo/$f"
    count=$((count + 1))
  fi
done
for net in testnet mainnet; do
  if [ -d "$creds/$net" ]; then
    cp -r "$creds/$net" "$stage/mistline-keys/near-credentials/$net"
    count=$((count + $(find "$creds/$net" -type f | wc -l)))
  fi
done
[ "$count" -gt 0 ] || { echo "nothing to back up" >&2; exit 1; }

(cd "$stage/mistline-keys" && find . -type f ! -name MANIFEST | sort | xargs sha256sum > MANIFEST)
echo "Backing up $count files:"
sed -E "s/^[0-9a-f]+ [ *]*\.\//  /" "$stage/mistline-keys/MANIFEST"

mkdir -p "$out_dir"
file="$out_dir/mistline-keys-$(date +%Y%m%d-%H%M%S).tar.gz.enc"
pass_args=()
[ -n "${BACKUP_PASS:-}" ] && pass_args=(-pass env:BACKUP_PASS)
tar -C "$stage" -czf - mistline-keys \
  | openssl enc -aes-256-cbc -pbkdf2 -iter 1000000 -md sha256 -salt "${pass_args[@]}" -out "$file"
echo "Encrypted to $file ($(wc -c < "$file") bytes)"

if [ "$upload" = 1 ]; then
  ssh "$remote" "mkdir -p ~/$remote_dir && chmod 700 ~/$remote_dir"
  scp -q "$file" "$remote:$remote_dir/"
  ssh "$remote" "chmod 600 ~/$remote_dir/$(basename "$file") && ls -l ~/$remote_dir/$(basename "$file")"
  echo "Copied to $remote:~/$remote_dir/"
fi
