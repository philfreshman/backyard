# Runs next to the runner in a job's container, and sends what is new in its log files. It only
# reads them: the runner doesn't know about it, and never waits for it.
renice -n 19 $$ >/dev/null 2>&1

# The runner's folder is there before the first step, so no step can put another one in front.
tries=0
until set -- /tmp/backyard-ci-runner.*/_diag && [ -d "$1" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 240 ] || exit 1
  sleep 0.5 || sleep 1
done 2>/dev/null
diag=$1
keep=$(mktemp -d /tmp/backyard-ci-log.XXXXXX) || exit 1

# send KIND FILE: sends the next piece of a file. Fails if there is nothing new.
# The size must be right even if the file changes, so the piece is taken out first.
send() {
  name=${2##*/}
  sent=0
  [ ! -e "$keep/$name.sent" ] || read -r sent <"$keep/$name.sent"
  size=$(wc -c <"$2") && [ "$size" -gt "$sent" ] || return 1
  tail -c "+$((sent + 1))" "$2" | head -c MAX_CHUNK_BYTES >"$keep/piece"
  size=$(($(wc -c <"$keep/piece")))
  [ "$size" -gt 0 ] || return 1
  # Nobody listens any more when this fails.
  printf '%s %s %s\n' "$1" "$name" "$size" && cat "$keep/piece" || exit 0
  echo "$((sent + size))" >"$keep/$name.sent"
  [ "$size" -lt MAX_CHUNK_BYTES ] || has_more=1
}

while :; do
  has_more=
  # The runner deletes a page within a second after its step. A second name for the same file
  # keeps its content until all of it is sent.
  for page in "$diag"/pages/*.log; do
    [ -e "$keep/${page##*/}" ] || ln "$page" "$keep/${page##*/}"
  done 2>/dev/null
  # All of it before the pages, because it says whose they are.
  for trace in "$diag"/Worker_*.log; do
    [ -e "$trace" ] || continue
    send trace "$trace"
    while [ -n "$has_more" ]; do
      has_more=
      send trace "$trace"
    done
  done
  for page in "$keep"/*.log; do
    [ -e "$page" ] || continue
    name=${page##*/}
    # An empty piece says that this page wasn't missed, even if nothing is in it yet.
    if [ ! -e "$keep/$name.sent" ]; then
      printf 'page %s 0\n' "$name" || exit 0
      echo 0 >"$keep/$name.sent"
    fi
    # Asked before the last look at the content, since nothing is written after that.
    is_over=
    [ -e "$diag/pages/$name" ] || is_over=1
    send page "$page" && continue
    [ -n "$is_over" ] || continue
    printf 'end %s 0\n' "$name" || exit 0
    rm -f "${keep:?}/${name:?}" "${keep:?}/${name:?}.sent"
  done
  [ -n "$has_more" ] || sleep 0.25 2>/dev/null || sleep 1
done
