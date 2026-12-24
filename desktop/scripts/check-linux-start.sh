#!/usr/bin/env bash
# Starts the app on a screen and with a password store that only exist for this check, and looks
# whether it works as far as it can without GitHub and a server.
#   scripts/check-linux-start.sh <AppImage | the installed command>
# Needs: dbus-run-session, xvfb-run, gnome-keyring-daemon, secret-tool, xwininfo, xdg-open
# and gio.
set -euo pipefail

readonly LINK_SCHEME="backyard-ci"
readonly SERVICE="dev.backyard-ci.desktop"
readonly LOG=".local/share/dev.backyard-ci.desktop/backyard.log"
# Nothing listens there, so the check reaches no real server.
readonly NO_WORKER="http://127.0.0.1:9"
readonly PATIENCE=60

fail() {
    echo "::error::$1"
    echo "What the app said:"
    cat "$HOME/app.log" || true
    exit 1
}

wait_for() {
    local what=$1 end=$((SECONDS + PATIENCE))
    shift
    until "$@"; do
        ((SECONDS < end)) || fail "No $what after $PATIENCE seconds."
        sleep 1
    done
}

has_window() { xwininfo -root -tree 2>/dev/null | grep -q '"Backyard"'; }
has_page() { pgrep -f WebKitWebProcess >/dev/null; }
has_device_key() { secret-tool lookup service "$SERVICE" username device-key >/dev/null 2>&1; }

has_logged() { grep -q "$1" "$HOME/$LOG" 2>/dev/null; }

# The browser ends linking with such a link. This asks like GNOME and Firefox do.
opens_links() {
    local handler
    handler=$(gio mime "x-scheme-handler/$LINK_SCHEME" 2>/dev/null | sed -n '1s/.*: //p')
    [[ -n $handler ]] && grep -q "^Exec=.*$(basename "$APP")" "$HOME/.local/share/applications/$handler"
}

unlock_password_store() {
    # The store is new, so this empty line becomes its password.
    echo | gnome-keyring-daemon --unlock --components=secrets >/dev/null
}

check_start() {
    unlock_password_store
    BACKYARD_CI_WORKER_URL=$NO_WORKER "$APP" >"$HOME/app.log" 2>&1 &
    local app=$!

    wait_for "window" has_window
    wait_for "page in the window" has_page
    wait_for "device key in the password store" has_device_key
    wait_for "start in the app's log" has_logged "info  Backyard .* started on "
    wait_for "reason in the app's log why there is no connection" has_logged "warn  connection: "
    wait_for "registration for $LINK_SCHEME:// links" opens_links

    # Like Chrome does. There is no desktop such as GNOME here, which is the hardest case for
    # xdg-open. It starts the app a second time, which hands the link over to the one that runs.
    BACKYARD_CI_WORKER_URL=$NO_WORKER timeout "$PATIENCE" xdg-open "$LINK_SCHEME://linked?state=check" \
        >>"$HOME/app.log" 2>&1 || fail "A link doesn't reach the app that is running."
    wait_for "refused link in the app's log" has_logged "warn  could not link: "
    kill -0 "$app" 2>/dev/null || fail "The app has ended."
    echo "$(basename "$APP") starts, keeps its key, writes its log and opens links."
}

if [[ ${1:-} != --inside ]]; then
    [[ $# -eq 1 ]] || { echo "usage: check-linux-start.sh <AppImage | the installed command>"; exit 1; }
    app=$(realpath "$(command -v "$1")")
    HOME=$(mktemp -d)
    export HOME
    # Every desktop has it. xdg-mime doesn't create it.
    mkdir "$HOME/.config"
    unset XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME
    exec dbus-run-session -- xvfb-run --auto-servernum "$0" --inside "$app"
fi
readonly APP=$2
trap 'kill $(jobs -p) 2>/dev/null || true' EXIT
check_start
