#!/usr/bin/env bash
# Spike for issue #11 (throwaway): follow the log of the job running in a
# container, from the Mac side, with nothing extra running in the container.
#
# Usage: spikes/live-log/tail-job.sh <container> [complete log file]
#
# The container must have a host folder mounted at the runner's _diag folder,
# as spikes/jit-runner/poll.sh does when DIAG_DIR is set. The runner writes
# each step's output to _diag/pages/<timeline>_<record>_<n>.log, and every
# line again to the job's own page (the record whose id the runner's trace
# names as "Job ID"). It writes them in 4 KB pieces, the rest when the step
# or the job ends, and deletes each page about half a second after that, once
# it is uploaded to GitHub.
#
# So the script opens each page as soon as it appears: an open file can still
# be read after it is deleted. It prints the step pages one after the other,
# each under a line with the step's name from the job message in the runner's
# trace (`docker logs`), and closes a step's page once the next one appears,
# because the step is then complete. Only the job's page stays open until the
# end. When the container has stopped, it copies the job's page, which holds
# the whole log, to the complete log file, at most MAX_LOG_BYTES of it.
#
# The mounted folder is written by the job, so everything in it is untrusted.
# The script reads only files named like pages, skips a page that is not a
# regular file (a symlink could point anywhere on the Mac), refuses the pages
# folder for the rest of the job once it is a symlink or not a folder, and
# opens at most MAX_PAGES pages. Checking and then opening by path leaves a
# short race; the app opens with O_NOFOLLOW | O_NONBLOCK and checks the open
# file instead (see "Security" in docs/overview.md).
#
# Environment:
#   INTERVAL       seconds between looks at the folder, default 0.2. A page
#                  lives about 0.5 s after its step ends, so a step with
#                  little output can be missed when this is slower.
#   MAX_LOG_BYTES  cap for the complete log file, default 100 MB
#   MAX_PAGES      pages opened per job at most, default 500

set -euo pipefail

readonly INTERVAL="${INTERVAL:-0.2}"
readonly MAX_LOG_BYTES="${MAX_LOG_BYTES:-104857600}"
readonly MAX_PAGES="${MAX_PAGES:-500}"
readonly PAGE_NAME='^[0-9a-f-]{36}_[0-9a-f-]{36}_[0-9]+\.log$'
readonly DIAG_PATH="/home/runner/_diag"
BOM="$(printf '\357\273\277')"
readonly BOM

fail() {
  echo "$*" >&2
  exit 1
}

# The host folder mounted at the runner's _diag folder.
diag_folder() {
  local container="$1"
  docker inspect --format \
    "{{range .Mounts}}{{if eq .Destination \"$DIAG_PATH\"}}{{.Source}}{{end}}{{end}}" \
    "$container"
}

# Follows the runner's trace and writes what the script needs from it, one
# tab-separated line each: "job <record id>" and "step <record id> <name>".
# A step's name is the first "lit" after its "displayNameToken" in the job
# message; its record id is the "id" that closes the step.
follow_trace() {
  local container="$1"
  docker logs --follow "$container" 2>&1 | awk '
    / Job ID [0-9a-f-]+$/ { print "job\t" $NF; fflush() }
    /"displayNameToken": \{/ { want = 1; next }
    want && /"lit": "/ {
      name = $0
      sub(/.*"lit": "/, "", name)
      sub(/",?$/, "", name)
      want = 0
      next
    }
    name != "" && /"id": "[0-9a-f-]+",?$/ {
      id = $NF
      gsub(/[",]/, "", id)
      print "step\t" id "\t" name
      fflush()
      name = ""
    }'
}

# The record id in a page's file name: <timeline>_<record>_<n>.log.
record_id() {
  local file
  file="$(basename "$1" .log)"
  file="${file#*_}"
  echo "${file%_*}"
}

step_name() {
  local record="$1" trace="$2"
  awk -F'\t' -v id="$record" '$1 == "step" && $2 == id { print $3; exit }' "$trace"
}

# Pages whose first bytes have not come yet, by file descriptor.
declare -A bom_pending=()

# Opens a page and sets OPENED_FD (not printed: a command substitution would
# open it in a subshell).
open_page() {
  local file="$1" fd
  exec {fd}<"$file"
  bom_pending[$fd]=1
  OPENED_FD="$fd"
}

close_page() {
  local fd="$1"
  unset "bom_pending[$fd]"
  exec {fd}<&-
}

# Streams what was added to the open page since the last call, without the
# byte order mark the runner writes at the start of each page. Streams rather
# than reads into a variable, so a large page costs no memory here.
print_new() {
  local fd="$1" start
  if [[ -n "${bom_pending[$fd]:-}" ]]; then
    start="$(dd bs=3 count=1 <&"$fd" 2>/dev/null; echo .)"
    start="${start%.}"
    [[ -n "$start" ]] || return 0
    unset "bom_pending[$fd]"
    [[ "$start" == "$BOM" ]] || printf '%s' "$start"
  fi
  cat <&"$fd"
}

# The pages folder must be a real folder. The job owns _diag and could make
# pages/ a symlink to any folder of the Mac.
pages_folder_ok() {
  local pages="$1"
  [[ ! -L "$pages" && -d "$pages" ]]
}

main() {
  (($# >= 1)) || fail "Usage: $0 <container> [complete log file]"
  ((BASH_VERSINFO[0] >= 5)) || fail "Needs bash 5 or later (macOS: brew install bash)."
  local container="$1" complete_log="${2:-}"
  local diag pages work trace job_record="" current="" file record name
  local opened=0 refused=""
  local -a job_pages=()
  local -A seen=()

  diag="$(diag_folder "$container")"
  [[ -n "$diag" ]] || fail "$container has no host folder mounted at $DIAG_PATH."
  pages="$diag/pages"
  work="$(mktemp -d)"
  trace="$work/trace.tsv"
  follow_trace "$container" >"$trace" &
  local follower=$!
  docker wait "$container" >"$work/exit-code" &
  local waiter=$!
  # Both end by themselves once the container stops; this is for Ctrl-C.
  # shellcheck disable=SC2064 # expand now: the values are fixed
  trap "pkill -P $follower || true; kill $follower $waiter 2>/dev/null || true; rm -rf '$work'" EXIT
  export LC_ALL=C

  while :; do
    [[ -n "$job_record" ]] || job_record="$(awk -F'\t' '$1 == "job" { print $2; exit }' "$trace")"
    if [[ -z "$refused" && -L "$pages" ]]; then
      refused=1
      echo "### refused $pages for the rest of the job: it is a symlink" >&2
    fi
    if [[ -z "$refused" && -n "$job_record" ]] && pages_folder_ok "$pages"; then
      # New pages, oldest first.
      while IFS= read -r file; do
        [[ -n "$file" && -z "${seen[$file]:-}" ]] || continue
        seen[$file]=1
        [[ "$(basename "$file")" =~ $PAGE_NAME ]] || continue
        if ! pages_folder_ok "$pages"; then
          refused=1
          echo "### refused $pages for the rest of the job: no longer a real folder" >&2
          break
        fi
        if [[ -L "$file" || ! -f "$file" ]]; then
          echo "### skipped $(basename "$file"): not a regular file" >&2
          continue
        fi
        if ((opened >= MAX_PAGES)); then
          ((opened > MAX_PAGES)) || echo "### opened $MAX_PAGES pages; ignoring the rest" >&2
          opened=$((MAX_PAGES + 1))
          continue
        fi
        opened=$((opened + 1))
        record="$(record_id "$file")"
        if [[ "$record" == "$job_record" ]]; then
          open_page "$file"
          job_pages+=("$OPENED_FD")
          continue
        fi
        # The step before is complete: print the rest of it and close it.
        if [[ -n "$current" ]]; then
          print_new "$current"
          close_page "$current"
        fi
        open_page "$file"
        current="$OPENED_FD"
        name="$(step_name "$record" "$trace")"
        printf '\n=== %s\n' "${name:-$record}"
      done < <(find "$pages" -maxdepth 1 -name '*.log' -exec stat -f '%.6FB %N' {} + 2>/dev/null |
        sort -n | cut -d' ' -f2-)
    fi
    [[ -z "$current" ]] || print_new "$current"
    kill -0 "$waiter" 2>/dev/null || break
    sleep "$INTERVAL"
  done

  [[ -z "$current" ]] || print_new "$current"
  printf '\n=== container stopped, exit code %s\n' "$(<"$work/exit-code")"
  if [[ -n "$complete_log" ]]; then
    # Not `… | head`: head stops reading at the cap, the loop then dies of
    # SIGPIPE, and pipefail would end the script. A process substitution's
    # status does not count.
    head -c "$MAX_LOG_BYTES" < <(for fd in "${job_pages[@]}"; do print_new "$fd"; done) >"$complete_log"
    echo "=== complete log: $complete_log ($(wc -l <"$complete_log" | tr -d ' ') lines)"
  fi
}

main "$@"
