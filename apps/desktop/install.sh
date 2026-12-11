#!/usr/bin/env bash
# Builds Backyard.app and installs it in /Applications, or in
# BACKYARD_APPS_DIR when that is set (see "Build and install" in
# docs/app.md). Run it with `bun run app:install`. The app is signed ad hoc,
# not notarized, and does not update itself: run this again to update it.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
apps_dir="${BACKYARD_APPS_DIR:-/Applications}"
installed="$apps_dir/Backyard.app"
built="$repo_root/apps/desktop/dist/mac-arm64/Backyard.app"

if pgrep -qf "^$installed/Contents/MacOS/Backyard"; then
  echo "Backyard is running from $installed. Quit it first (Backyard > Quit Backyard), then run this again." >&2
  exit 1
fi

rm -rf "$repo_root/apps/desktop/dist"
bun run --cwd "$repo_root/apps/desktop" build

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
