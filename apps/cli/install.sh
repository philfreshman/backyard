#!/usr/bin/env bash
# Builds the `backyard` CLI into one file with `bun build --compile` and
# installs it in ~/.local/bin, or in BACKYARD_BIN_DIR when that is set (see
# "Build and install" in docs/app.md). Run it with `bun run cli:install`.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
bin_dir="${BACKYARD_BIN_DIR:-$HOME/.local/bin}"
build_dir="$(mktemp -d)"
trap 'rm -rf "$build_dir"' EXIT

bun build --compile --outfile "$build_dir/backyard" "$repo_root/apps/cli/src/main.ts"
mkdir -p "$bin_dir"
install -m 0755 "$build_dir/backyard" "$bin_dir/backyard"
echo "Installed backyard in $bin_dir."

case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *) echo "$bin_dir is not on your PATH. Add it, for example in ~/.zshrc: export PATH=\"$bin_dir:\$PATH\"" >&2 ;;
esac
