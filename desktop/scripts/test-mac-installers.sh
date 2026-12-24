#!/usr/bin/env bash
# Builds the Mac installers and updates the way release.yml does, without signing them, and checks
# them.
#   scripts/test-mac-installers.sh [arm64] [x86_64]   (both without an argument)
# It runs on your own Mac and not in CI, because GitHub often has no Mac free for hours.
set -euo pipefail

cd "$(dirname "$0")/.."

# Stops Tauri from opening a Finder window to arrange the icons in the disk image.
export CI=true

readonly WITH_UPDATE='{"bundle":{"createUpdaterArtifacts":true}}'

fail() {
    echo "$1" >&2
    exit 1
}

rust_target() {
    case $1 in
        arm64) echo aarch64-apple-darwin ;;
        x86_64) echo x86_64-apple-darwin ;;
        *) fail "Unknown processor $1. Use arm64 or x86_64." ;;
    esac
}

test_installer() {
    local processor=$1 target bundles
    target=$(rust_target "$processor")
    bundles="target/$target/release/bundle"

    rustup target list --installed | grep -qx "$target" ||
        fail "Rust can't build for $processor yet. Run: rustup target add $target"

    # An installer left from an earlier version would be checked along with the new one.
    rm -rf "$bundles"
    bun run tauri build --target "$target" --no-bundle
    bun run tauri bundle --target "$target" --bundles app,dmg --no-sign --config "$WITH_UPDATE"
    scripts/check-mac-installer.sh "$bundles"/dmg/*.dmg "$processor"
    scripts/check-mac-installer.sh "$bundles/macos/Backyard.app.tar.gz" "$processor"
}

[[ $(uname) == Darwin ]] || fail "Mac installers can only be built on a Mac."

if [[ $# -eq 0 ]]; then set -- arm64 x86_64; fi
for processor in "$@"; do
    test_installer "$processor"
done
