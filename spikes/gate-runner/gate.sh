#!/usr/bin/env bash
# Spike for issue #9 (throwaway): one shared actions/runner install on the Mac
# that serves several gates, each with its own folder.
#
# Usage: spikes/gate-runner/gate.sh <command> [name]
#   install        Download actions/runner for macOS arm64, check its SHA-256
#                  against the release notes and unpack it into the shared
#                  install.
#   add <name>     Make the gate's folder and register it with the test repo
#                  with only the label backyard-gate. The folder's bin/ holds
#                  hard links to the shared install's files (no extra disk),
#                  except Runner.Worker, the program that runs a job: the
#                  gate gets a stub in its place that exits with an error.
#                  WITH_WORKER=1 keeps Runner.Worker (control test only).
#   start <name>   Start the gate's listener in the background.
#   stop <name> [signal]
#                  Send the listener a signal (default TERM, a clean stop)
#                  and wait until it has exited. Not INT: a program started
#                  in the background by a script inherits SIGINT ignored.
#   pid <name>     The listener's process ID, if it is running (checked
#                  against the gate's own bin/Runner.Listener).
#   status <name>  GitHub's status for the gate: online or offline.
#   remove <name>  Stop the gate, remove its registration and delete its folder.
#
# Why hard links: the runner takes its config folder (.runner, .credentials,
# _diag) from where its program lives and resolves symlinks first, so a gate
# folder with a symlinked bin/ would write into the shared install.
#
# Environment:
#   REPO            default philfreshman/backyard-test (must be private)
#   RUNNER_VERSION  default 2.338.2 (the job image's runner version)
#   SPIKE_DIR       default ~/Library/Caches/backyard-spike
#
# Registration and removal tokens come from `gh api` and are only passed to
# the runner; the runner keeps its credentials in the gate folder, outside
# the repo.

set -euo pipefail

readonly REPO="${REPO:-philfreshman/backyard-test}"
readonly RUNNER_VERSION="${RUNNER_VERSION:-2.338.2}"
readonly SPIKE_DIR="${SPIKE_DIR:-$HOME/Library/Caches/backyard-spike}"
readonly INSTALL_DIR="$SPIKE_DIR/runner-$RUNNER_VERSION"
readonly GATES_DIR="$SPIKE_DIR/gates"
readonly LABEL="backyard-gate"
readonly PACKAGE="actions-runner-osx-arm64-$RUNNER_VERSION.tar.gz"

fail() {
  echo "$*" >&2
  exit 1
}

gate_dir() {
  [[ -n "${1:-}" ]] || fail "A gate name is needed."
  echo "$GATES_DIR/$1"
}

release_sha256() {
  gh release view "v$RUNNER_VERSION" --repo actions/runner --json body --jq .body |
    sed -n 's/.*BEGIN SHA osx-arm64 -->\([0-9a-f]\{64\}\)<.*/\1/p'
}

install_runner() {
  local download_dir="$SPIKE_DIR/download" sha256
  if [[ -x "$INSTALL_DIR/bin/Runner.Listener" ]]; then
    echo "Runner $RUNNER_VERSION is already installed in $INSTALL_DIR"
    return
  fi
  sha256="$(release_sha256)"
  [[ -n "$sha256" ]] || fail "No osx-arm64 SHA-256 in the release notes of v$RUNNER_VERSION."
  mkdir -p "$download_dir" "$INSTALL_DIR"
  curl --fail --silent --show-error --location --output "$download_dir/$PACKAGE" \
    "https://github.com/actions/runner/releases/download/v$RUNNER_VERSION/$PACKAGE"
  (cd "$download_dir" && echo "$sha256  $PACKAGE" | shasum -a 256 --check)
  tar -xzf "$download_dir/$PACKAGE" -C "$INSTALL_DIR"
  echo "Installed runner $RUNNER_VERSION in $INSTALL_DIR"
}

make_gate_folder() {
  local dir="$1"
  [[ -x "$INSTALL_DIR/bin/Runner.Listener" ]] || fail "Run '$0 install' first."
  [[ ! -e "$dir" ]] || fail "$dir already exists. Remove the gate first."
  mkdir -p "$dir/bin"
  (cd "$INSTALL_DIR/bin" && pax -rwl . "$dir/bin")
  if [[ "${WITH_WORKER:-0}" != 1 ]]; then
    rm -f "$dir/bin/Runner.Worker" "$dir/bin/Runner.Worker.dll"
    printf '%s\n' '#!/bin/sh' 'echo "A Backyard gate never runs jobs." >&2' 'exit 1' >"$dir/bin/Runner.Worker"
    chmod +x "$dir/bin/Runner.Worker"
  fi
}

runner_token() {
  gh api --method POST "repos/$REPO/actions/runners/$1" --jq .token
}

add_gate() {
  local name="$1" dir token
  dir="$(gate_dir "$name")"
  [[ "$(gh api "repos/$REPO" --jq .private)" == true ]] || fail "$REPO is not private."
  make_gate_folder "$dir"
  token="$(runner_token registration-token)"
  (cd "$dir" && ./bin/Runner.Listener configure --unattended \
    --url "https://github.com/$REPO" --token "$token" --name "$name" \
    --no-default-labels --labels "$LABEL" --disableupdate --work _work --replace)
}

listener_pid() {
  local dir pid
  dir="$(gate_dir "$1")"
  [[ -f "$dir/listener.pid" ]] || return 0
  pid="$(<"$dir/listener.pid")"
  # After a reboot the PID may belong to another program: only a process
  # running this gate's own listener counts.
  if [[ "$(ps -o command= -p "$pid" 2>/dev/null)" == "$dir/bin/Runner.Listener run"* ]]; then
    echo "$pid"
  fi
}

start_gate() {
  local dir
  dir="$(gate_dir "$1")"
  [[ -z "$(listener_pid "$1")" ]] || fail "Gate $1 is already running."
  nohup "$dir/bin/Runner.Listener" run >>"$dir/listener.log" 2>&1 &
  echo "$!" >"$dir/listener.pid"
  echo "$!"
}

stop_gate() {
  local pid
  pid="$(listener_pid "$1")"
  [[ -n "$pid" ]] || return 0
  kill -s "${2:-TERM}" "$pid"
  while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done
}

gate_status() {
  gh api "repos/$REPO/actions/runners" --paginate \
    --jq ".runners[] | select(.name == \"$1\") | .status"
}

remove_gate() {
  local name="$1" dir token
  dir="$(gate_dir "$name")"
  stop_gate "$name"
  if [[ -f "$dir/.runner" ]]; then
    token="$(runner_token remove-token)"
    (cd "$dir" && ./bin/Runner.Listener remove --token "$token")
  fi
  rm -rf "$dir"
}

main() {
  local command="${1:-}"
  shift || true
  case "$command" in
    install) install_runner ;;
    add) add_gate "${1:-}" ;;
    start) start_gate "${1:-}" ;;
    stop) stop_gate "${1:-}" "${2:-TERM}" ;;
    pid) listener_pid "${1:-}" ;;
    status) gate_status "${1:-}" ;;
    remove) remove_gate "${1:-}" ;;
    *) fail "Usage: $0 install | add|start|stop|pid|status|remove <name>" ;;
  esac
}

main "$@"
