#!/usr/bin/env bash
# Henter siste versjon fra GitHub og kjører install.sh.
main() {
  set -euo pipefail
  dir=$(mktemp -d)
  curl -fsSL https://codeload.github.com/edgartandberg/nar-kan-du/tar.gz/refs/heads/main | tar -xz -C "$dir" --strip-components=1 --no-same-owner
  bash "$dir/install.sh" "$@"
}
main "$@"
