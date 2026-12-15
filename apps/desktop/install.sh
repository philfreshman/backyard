#!/usr/bin/env bash
# Builds Backyard.app and installs it in /Applications, or in
# BACKYARD_APPS_DIR when that is set (see "Build and install" in
# docs/app.md). Run it with `bun run app:install`. The app is signed with the
# Developer ID in the keychain, or ad hoc when there is none, is not
# notarized, and does not update itself: run this again to update it.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
apps_dir="${BACKYARD_APPS_DIR:-/Applications}"
installed="$apps_dir/Backyard.app"
built="$repo_root/apps/desktop/dist/mac-arm64/Backyard.app"

if pgrep -qf "^$installed/Contents/MacOS/Backyard"; then
  echo "Backyard is running from $installed. Quit it first (Backyard > Quit Backyard), then run this again." >&2
  exit 1
fi

# How the build signs the app (see "App signing" in docs/decisions.md). With
# the Developer ID Application certificate in the keychain, or the one
# CSC_NAME names, under the hardened runtime; electron-builder finds it, and
# nothing in the repo names it. Without one, ad hoc, with the hardened runtime
# off: under it, macOS refuses to load Electron's frameworks, whose ad-hoc
# signature has no team ID. CSC_IDENTITY_AUTO_DISCOVERY=false, which turns
# electron-builder's lookup off, signs ad hoc too. bun adds the options after
# `build` to the end of that script, so they reach electron-builder.
build=(build)
sign_ad_hoc() {
  echo "$1; signing ad hoc. macOS will ask for the keychain item after this install." >&2
  build+=(-c.mac.identity=- -c.mac.hardenedRuntime=false)
}
if [[ -n "${CSC_NAME:-}" ]]; then
  echo "Signing with the Developer ID Application certificate CSC_NAME names."
elif [[ "${CSC_IDENTITY_AUTO_DISCOVERY:-}" == "false" ]]; then
  sign_ad_hoc "CSC_IDENTITY_AUTO_DISCOVERY is false, so no Developer ID Application certificate is looked for"
else
  # Counted by name: electron-builder signs with an identity by its name, and
  # two certificates under one name, as after a renewal, belong to the same
  # team, so the keychain item trusts the app either way. -v lists only
  # valid certificates, not expired or revoked ones. When security fails,
  # the count is 0 and the app is signed ad hoc.
  developer_ids="$(security find-identity -v -p codesigning | grep -o '"Developer ID Application: [^"]*"' | sort -u | grep -c . || true)"
  case "$developer_ids" in
    0) sign_ad_hoc "No Developer ID Application certificate found" ;;
    1) echo "Signing with the Developer ID Application certificate in the keychain." ;;
    *)
      echo "The keychain has $developer_ids Developer ID Application certificates. Set CSC_NAME to the one to sign with (its name without \"Developer ID Application: \") and run this again." >&2
      exit 1
      ;;
  esac
fi

rm -rf "$repo_root/apps/desktop/dist"
bun run --cwd "$repo_root/apps/desktop" "${build[@]}"

# Copy into a folder of this run's own next to the old app first, so a
# failed copy leaves the old app whole, and two runs do not clash. The swap
# is two renames; the old app is removed with the folder.
staging="$(mktemp -d "$apps_dir/.Backyard.XXXXXX")"
trap 'rm -rf "$staging"' EXIT
ditto "$built" "$staging/Backyard.app"
if [[ -e "$installed" ]]; then
  mv "$installed" "$staging/old.app"
fi
if ! mv "$staging/Backyard.app" "$installed"; then
  [[ -e "$staging/old.app" ]] && mv "$staging/old.app" "$installed"
  exit 1
fi
echo "Installed Backyard in $installed."
