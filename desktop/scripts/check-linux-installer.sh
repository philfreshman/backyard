#!/usr/bin/env bash
# Checks what is inside a Linux installer, without installing it.
#   scripts/check-linux-installer.sh <AppImage|deb>
set -euo pipefail

readonly LINK_SCHEME="backyard-ci"
readonly PROCESSOR="Advanced Micro Devices X86-64"
# The glibc (the system's basic library) of Ubuntu 24.04, the oldest system in
# docs/getting-started.md. A program that needs a newer one doesn't start there.
readonly NEWEST_GLIBC="2.39"
# The bundler writes the format into the program. The app chooses by it how it is updated.
readonly FORMAT_MARK="__TAURI_BUNDLE_TYPE_VAR_"

fail() {
    echo "::error::$1"
    exit 1
}

open_file() {
    local file=$1
    if [[ $file == *.deb ]]; then
        dpkg-deb --extract "$file" "$OPENED"
    else
        (cd "$OPENED" && "$file" --appimage-extract >/dev/null && mv squashfs-root/* .)
    fi
}

check_program() {
    local program=$1 format=$2
    readelf --file-header "$program" | grep -q "$PROCESSOR" || fail "The app is not built for x64."
    grep -aq "$FORMAT_MARK$format" "$program" || fail "The app doesn't know that it is a $format."
}

# The libraries that come along count too.
check_glibc() {
    local newest
    # objdump complains about every file that isn't a program or a library.
    newest=$(find "$OPENED" -type f -print0 |
        { xargs -0 objdump --dynamic-syms 2>/dev/null || true; } |
        grep -o 'GLIBC_[0-9.]*' | cut -d _ -f 2 | sort --unique --version-sort | tail -1)
    [[ -n $newest ]] || fail "Found no program that says which glibc it needs."
    [[ $(printf '%s\n' "$newest" "$NEWEST_GLIBC" | sort --version-sort | tail -1) == "$NEWEST_GLIBC" ]] ||
        fail "The app needs glibc $newest, but the oldest system we support has $NEWEST_GLIBC."
}

check_installer() {
    local file format=DEB
    file=$(realpath "$1")
    [[ -f $file ]] || fail "There is no installer at $file."
    [[ $file == *.deb ]] || format=APP
    open_file "$file"

    check_program "$OPENED/usr/bin/backyard-ci" "$format"
    check_glibc
    grep -Eq "^MimeType=.*x-scheme-handler/$LINK_SCHEME(;|$)" "$OPENED"/usr/share/applications/*.desktop ||
        fail "The app does not open $LINK_SCHEME:// links."
    echo "$(basename "$file") is fine."
}

[[ $# -eq 1 ]] || fail "usage: check-linux-installer.sh <AppImage|deb>"
OPENED=$(mktemp -d)
readonly OPENED
trap 'rm -rf "$OPENED"' EXIT
check_installer "$1"
