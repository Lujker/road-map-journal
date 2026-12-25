#!/usr/bin/env bash
# Run from the RMJ source tree with a sibling Atlas checkout. No live profile.
set -euo pipefail
cd "$(dirname "$0")/../.."
atlas=$(realpath "${ATLAS_ROOT:-../atlas}")
[[ $# == 0 || ($# == 1 && $1 == --stack) ]] || { echo "Usage: $0 [--stack]" >&2; exit 2; }
pin=$(awk '/git .*rmj.* archive / {print $5}' "$atlas/packaging/stack.sh")
[[ $pin =~ ^[0-9a-f]{40}$ ]]
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
printf 'Atlas %s\n' "$(git -C "$atlas" rev-parse HEAD)"
if [[ ${1:-} == --stack ]]; then
  hub=$(realpath "${ATLAS_HUB:-../social-mcp-hub}")
  hub_pin=$(awk '/git .*hub.* archive / {print $5}' "$atlas/packaging/stack.sh")
  [[ $hub_pin =~ ^[0-9a-f]{40}$ ]]
  # The upstream harness exports HEAD from both repositories. Point disposable refs at the exact commits.
  git clone -q --shared --no-checkout . "$tmp/rmj"
  git clone -q --shared --no-checkout "$hub" "$tmp/hub"
  ln -s "$hub/.venv" "$tmp/hub/.venv"
fi
for ref in "$pin" HEAD; do
  sha=$(git rev-parse --verify "$ref^{commit}")
  echo "RMJ $sha"
  mkdir -p "$tmp/$sha"
  git archive "$sha" scripts/roadctl.mjs scripts/roadctl examples/observe/rmj.mjs | tar -xf - -C "$tmp/$sha"
  (cd "$atlas" && ATLAS_RMJ="$tmp/$sha" node --test test/{control-bridge,host-restart,owner-plugin,receipt-recovery}.test.mjs)
  if [[ ${1:-} == --stack ]]; then
    hub_sha=$(git -C "$hub" rev-parse --verify "${hub_pin}^{commit}")
    echo "Hub $hub_sha"
    git -C "$tmp/rmj" update-ref --no-deref HEAD "$sha"
    git -C "$tmp/hub" update-ref --no-deref HEAD "$hub_sha"
    ATLAS_RMJ="$tmp/rmj" ATLAS_HUB="$tmp/hub" bash "$atlas/integration/stack/run.sh"
    hub_pin=HEAD
  fi
done
