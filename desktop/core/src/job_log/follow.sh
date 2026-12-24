# shellcheck shell=sh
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

# The runner deletes a page within a second after its step, and sooner if a step prints much. A
# second name for the same file keeps its content until all of it is sent. The note of what was sent
# stays behind, so that the page doesn't come again.
hold_pages() {
    for new in "$diag"/pages/*.log; do
        held=$keep/${new##*/}
        [ -e "$held.sent" ] || [ -e "$held" ] || ln "$new" "$held"
    done 2>/dev/null
}

# sent_of NAME: sets `sent` to how much of a file was sent.
sent_of() {
    sent=0
    [ ! -e "$keep/$1.sent" ] || read -r sent <"$keep/$1.sent"
    # Empty if the disk was full.
    sent=${sent:-0}
}

# send KIND FILE: sends the next piece of a file. Fails if there is nothing new.
# The size must be right even if the file changes, so the piece is taken out first.
send() {
    name=${2##*/}
    sent_of "$name"
    size=$(wc -c <"$2") && [ "$size" -gt "$sent" ] || return 1
    tail -c "+$((sent + 1))" "$2" | head -c MAX_CHUNK_BYTES >"$keep/piece"
    size=$(($(wc -c <"$keep/piece")))
    [ "$size" -gt 0 ] || return 1
    # Written before the piece is sent: on a full disk this fails, and the piece waits instead of
    # coming again and again.
    echo "$((sent + size))" >"$keep/next" || return 1
    # Nobody listens any more when this fails.
    printf '%s %s %s\n' "$1" "$name" "$size" && cat "$keep/piece" || exit 0
    mv -f "$keep/next" "$keep/$name.sent"
    # shellcheck disable=SC2170 # The app puts the number there.
    [ "$size" -lt MAX_CHUNK_BYTES ] || has_more=1
}

# is_sent FILE: whether nothing of it is left to send.
is_sent() {
    sent_of "${1##*/}"
    [ "$(wc -c <"$1")" -le "$sent" ]
}

# place_of NAME: sets `number` to the place of a page among those of its step, and `step` to what
# the names of these have in common. A name that the runner doesn't give has no place.
place_of() {
    step=${1%_*}
    number=${1##*_}
    number=${number%.log}
    case $number in '' | 0* | *[!0-9]*) number=0 ;; esac
}

# look_around: sets `first` and `last` to the places of the first and the last page of `step` that are
# here. Those between them can be missing.
look_around() {
    first=$number
    last=$number
    for other in "$keep/$step"_*.log; do
        place=${other##*_}
        place=${place%.log}
        case $place in '' | 0* | *[!0-9]*) continue ;; esac
        [ "$place" -ge "$first" ] || first=$place
        [ "$place" -le "$last" ] || last=$place
    done
}

while :; do
    has_more=
    hold_pages
    # All of it before the pages, because it says whose they are.
    for trace in "$diag"/Worker_*.log; do
        [ -e "$trace" ] || continue
        send trace "$trace"
        while [ -n "$has_more" ]; do
            has_more=
            # A page can come and go while a long trace is sent.
            hold_pages
            send trace "$trace"
        done
    done
    for page in "$keep"/*.log; do
        [ -e "$page" ] || continue
        hold_pages
        name=${page##*/}
        place_of "$name"
        look_around
        # The pages of a step are one text, so those before must be through.
        [ "$first" -eq "$number" ] || continue
        # An empty piece says that this page wasn't missed, even if nothing is in it yet.
        if [ ! -e "$keep/$name.sent" ]; then
            printf 'page %s 0\n' "$name" || exit 0
            echo 0 >"$keep/$name.sent"
        fi
        # Asked before the last look at the content, since nothing is written after that.
        is_over=
        has_next=
        [ -e "$diag/pages/$name" ] || is_over=1
        [ "$last" -eq "$number" ] || has_next=1
        if [ "$last" -gt $((number + 1)) ]; then
            # A step prints faster than this can send. The app keeps no more than a page of it anyway, so
            # only the last pages matter, and with the number of lines the rest can still be counted.
            sent_of "$name"
            lines=$(($(tail -c "+$((sent + 1))" "$page" | wc -l)))
            printf 'skip %s %s\n' "$name" "$lines" || exit 0
        else
            send page "$page" && continue
            # On a full disk nothing can be sent, and the page would be lost if it ended here.
            is_sent "$page" || continue
        fi
        [ -n "$is_over$has_next" ] || continue
        printf 'end %s 0\n' "$name" || exit 0
        rm -f "${keep:?}/${name:?}"
        [ -z "$has_next" ] || has_more=1
    done
    # Without a pause this would take a whole processor.
    [ -n "$has_more" ] || sleep 0.25 2>/dev/null || sleep 1 || exit 1
done
