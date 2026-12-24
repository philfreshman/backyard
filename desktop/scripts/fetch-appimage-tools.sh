#!/usr/bin/env bash
# Downloads the programs Tauri packs an AppImage with, and refuses them if they changed. Tauri would
# download them itself, but takes whatever is there on that day, and it ends up in what we sign.
#   scripts/fetch-appimage-tools.sh   (Linux x64, before `tauri build` or `tauri bundle`)
# After an update of Tauri, compare the names and addresses with prepare_tools in its
# crates/tauri-bundler/src/bundle/linux/appimage/linuxdeploy.rs. A tool it doesn't find in the
# folder below is one it downloads itself.
set -euo pipefail

# Where Tauri looks for them.
readonly TOOLS="${XDG_CACHE_HOME:-$HOME/.cache}/tauri"
readonly TAURI_TOOLS=https://github.com/tauri-apps/binary-releases/releases/download

fetch() {
    local file="$TOOLS/$1" checksum=$2 address=$3
    mkdir -p "$(dirname "$file")"
    curl --fail --silent --show-error --location --retry 3 --output "$file" "$address"
    if ! sha256sum --check --quiet <<<"$checksum  $file"; then
        echo "::error::$address is not the file we know: $(sha256sum "$file" | cut -d ' ' -f 1)"
        rm "$file"
        exit 1
    fi
    chmod +x "$file"
}

fetch AppRun-x86_64 \
    f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f \
    "$TAURI_TOOLS/apprun-old/AppRun-x86_64"
fetch linuxdeploy-07333c6-x86_64/linuxdeploy-07333c6-x86_64.AppImage \
    36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62 \
    "$TAURI_TOOLS/linuxdeploy-07333c6/linuxdeploy-x86_64.AppImage"
fetch linuxdeploy-plugin-appimage-x86_64/linuxdeploy-plugin-appimage.AppImage \
    992d502a248e14ab185448ddf6f6e7d25558cb84d4623c354c3af350c25fccb3 \
    https://github.com/linuxdeploy/linuxdeploy-plugin-appimage/releases/download/1-alpha-20250213-1/linuxdeploy-plugin-appimage-x86_64.AppImage
# The start of every AppImage, which opens the rest of the file.
fetch appimage-runtime \
    2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d \
    https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64

# The tool would download the newest one otherwise.
echo "LDAI_RUNTIME_FILE=$TOOLS/appimage-runtime" >> "${GITHUB_ENV:-/dev/stdout}"
