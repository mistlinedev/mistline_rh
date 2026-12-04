#!/usr/bin/env bash
# Opens a bundle made by ops/scripts/backup-keys.sh on any machine with bash, tar and OpenSSL 1.1.1
# or later (the VPS works too). It only unpacks into a new folder and checks every file against the
# manifest. Copying the files into place is left to the operator:
#
#   bash restore-keys.sh mistline-keys-YYYYmmdd-HHMMSS.tar.gz.enc [target folder]
#
#   repo/<path>              goes to the same path in a clone of the veilstop repo
#   near-credentials/testnet goes to ~/.near-credentials/testnet
#   near-credentials/mainnet goes to ~/.near-credentials/mainnet
#
# Delete the unpacked folder once the files are in place. A wrong passphrase stops with "bad decrypt" or a tar error and leaves an empty folder.
set -euo pipefail

file="${1:?usage: restore-keys.sh <bundle.tar.gz.enc> [target folder]}"
target="${2:-./mistline-restore-$(date +%Y%m%d-%H%M%S)}"
[ -e "$target" ] && { echo "$target already exists" >&2; exit 1; }
mkdir -p "$target"
chmod 700 "$target"

pass_args=()
[ -n "${BACKUP_PASS:-}" ] && pass_args=(-pass env:BACKUP_PASS)
openssl enc -d -aes-256-cbc -pbkdf2 -iter 1000000 -md sha256 "${pass_args[@]}" -in "$file" | tar -C "$target" -xzf -

(cd "$target/mistline-keys" && sha256sum -c --quiet MANIFEST)
echo "Restored $(($(wc -l < "$target/mistline-keys/MANIFEST"))) files into $target/mistline-keys, manifest checked:"
sed -E "s/^[0-9a-f]+ [ *]*\.\//  /" "$target/mistline-keys/MANIFEST"
