#!/usr/bin/env bash
# Checks a Mac installer the way a user gets it: opens the disk image and looks at the app inside.
#   scripts/check-mac-installer.sh <dmg> <arm64|x86_64> [--signed]
# --signed also requires our Developer ID signature and Apple's approval. Tauri only warns when it
# skips one of those, so a release has to check the result.
set -euo pipefail

readonly LINK_SCHEME="backyard-ci"
# How macOS itself recognises a Developer ID certificate (Apple's TN3127): by the marks Apple puts
# in the certificates, not by a name anyone could choose.
readonly DEVELOPER_ID='anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'

fail() {
  echo "::error::$1"
  exit 1
}

check_processor() {
  local app=$1 expected=$2 executable actual
  executable=$(/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" "$app/Contents/Info.plist")
  actual=$(lipo -archs "$app/Contents/MacOS/$executable")
  [[ $actual == "$expected" ]] || fail "The app is built for $actual, not for $expected."
}

check_link_scheme() {
  local app=$1 schemes
  schemes=$(/usr/libexec/PlistBuddy -c "Print :CFBundleURLTypes:0:CFBundleURLSchemes" \
    "$app/Contents/Info.plist") || fail "The app opens no links at all."
  grep -qx " *$LINK_SCHEME" <<<"$schemes" || fail "The app does not open $LINK_SCHEME:// links."
}

check_signature() {
  local path=$1 name
  name=$(basename "$path")
  codesign --verify --deep --strict -R="$DEVELOPER_ID" "$path" ||
    fail "$name is not signed with a Developer ID certificate."
  xcrun stapler validate "$path" || fail "$name does not carry Apple's approval (notarization)."
}

check_installer() {
  local dmg=$1 processor=$2 mode=${3:-} app="$MOUNT_POINT/Backyard.app"
  [[ -f $dmg ]] || fail "There is no installer at $dmg."
  hdiutil attach -quiet -readonly -nobrowse -mountpoint "$MOUNT_POINT" "$dmg"
  trap 'hdiutil detach -quiet "$MOUNT_POINT"' EXIT

  check_processor "$app" "$processor"
  check_link_scheme "$app"
  if [[ $mode == --signed ]]; then
    check_signature "$dmg"
    check_signature "$app"
  fi
  echo "$(basename "$dmg") is fine."
}

[[ $# -ge 2 ]] || fail "usage: check-mac-installer.sh <dmg> <arm64|x86_64> [--signed]"
MOUNT_POINT=$(mktemp -d)
readonly MOUNT_POINT
check_installer "$@"
