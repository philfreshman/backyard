# Device connection

Each device keeps one WebSocket to the worker. The worker side is the `DeviceSession` Durable
Object, one instance per device ID (see [linking](linking.md) for device IDs and keys).

## Connecting

`GET <worker>/devices/connect?device=<deviceId>` with `Upgrade: websocket`.

| Answer | When                                      |
| ------ | ----------------------------------------- |
| `101`  | Upgraded; the handshake starts            |
| `400`  | `device` isn't a device ID                |
| `404`  | The device was never linked (unknown key) |
| `426`  | Not a WebSocket upgrade                   |

## Messages

All frames are JSON text.

1. Worker → device: `{"type":"challenge","nonce":"…"}`
2. Device → worker: `{"type":"auth","signature":"…"}`, the base64url Ed25519 signature over
   `backyard-ci:connect:<deviceId>:<nonce>` with the device key.
3. Worker → device: `{"type":"ready","features":["run_refused","job_conclusion","pause","deliveries"]}`.
   From now on the device is online. `features` names what this worker can do that older ones couldn't. It is
   missing with an older worker, and an older app ignores it.

Anything other than a valid `auth` as the first message closes the socket with `4001`. A socket
that doesn't authenticate within 10 seconds is closed with `4003`.

After `ready`:

| Direction       | Message                                                                                                                                                  |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| device → worker | `{"type":"ping"}` every 20 seconds; answered with `{"type":"pong"}`                                                                                      |
| worker → device | `{"type":"job","runId","jobId","runAttempt","repository",…details,"triggeringActor"?,"labels","image"?,"jitConfig"?}`                                    |
| device → worker | `{"type":"job_finished","runId","jobId","outcome","detail"?}` when a job's runner exits                                                                  |
| worker → device | `{"type":"prepare","runId","repository","image"?}` after `pick` approves a run                                                                           |
| worker → device | `{"type":"run_refused","runId","repository","reason",…}` when `pick` sends a run to GitHub ([all fields](pick.md#telling-the-device))                    |
| worker → device | `{"type":"job_status","runId","jobId","runAttempt","repository"?,…details,"action","conclusion"?,"startedAt"?,"completedAt"?,"delivery"?}` from webhooks |
| device → worker | `{"type":"received","delivery"}` once the device has saved a message with a `delivery` ([kept messages](#kept-messages))                                 |
| device → worker | `{"type":"pause","id","onlyIfIdle"?}` to take no new runs; answered with `pause_state`                                                                   |
| worker → device | `{"type":"pause_state","id","paused","openRuns"}`                                                                                                        |
| device → worker | `{"type":"resume"}` to take new runs again                                                                                                               |

A device ignores messages it doesn't know, so the worker can be newer than the app. The worker closes
the connection over a message it doesn't know, so the app sends `pause` and `resume` only to a worker
that names `pause` in `features`, and `received` only to one that names `deliveries`.

The `detail` of a finished job says in words how it ended, such as `runner exited with 1` or why it didn't start.
The app takes out [what is or looks like a secret](security.md#the-apps-log-and-problem-reports) and shortens
the text to 1000 characters, counted as JavaScript does: an emoji is two. A worker shortens a longer `detail`
itself, because an older app sends it whole. An older worker closes the connection over it, and the report is lost.

`…details` stands for `"name"?,"workflow"?,"branch"?,"commit"?`: what the job is about, for the app to
show. `startedAt` and `completedAt` are GitHub's times in ms. An older worker sends none of these, and no
`runAttempt`. Of a refused run it only says `runId`, `repository` and `reason`.

App and worker don't share code for these messages, so both are tested with
[the same examples](../worker/test/devices/example-messages.json): the app must write what the worker reads, and the
other way round. A new or changed message needs an example there.

## Kept messages

A job can end while the device is offline, and a run can go to GitHub because of it. So the worker keeps:

- the result of every job it gave to the device: the `job_status` with `"action":"completed"`, but only its IDs,
  attempt, conclusion and times. It leaves out the repository and all names, because the app has them;
- why a run went to GitHub: the whole `run_refused`.

For both:

- The message carries a `delivery`, an ID such as `job:9001` or `run:42:1` (run and attempt). The device answers `received` with that ID
  once it has saved the message, and the worker deletes it.
- The worker sends everything it still keeps after each `ready`. So a message can come twice, and the
  device has to cope with that.
- It also keeps a message while the device is online, because a dead connection takes up to a minute to
  notice.
- It keeps them for 7 days, which covers a long weekend: at most 100 results, 100 runs of the owner and 50
  runs of other people. Each kind has its own limit, so a busy repository can't push out the owner's news.
  After that the app can't learn a result any more and shows it as unknown, and a run is missing from its list.

An older app ignores `delivery` and confirms nothing, so for it the messages stay until the 7 days are over
and come again after each reconnect.

## Pausing

Before the app restarts for an [update](updates.md), it asks the worker to send it no new runs.
While a device is paused, `pick` sends new runs to GitHub (`device_paused`). Jobs of runs that were
approved before still arrive.

- `pause` stops new runs at once. With `"onlyIfIdle":true` it does so only if no approved run is still
  open. Otherwise the device takes new runs, even if it was paused before.
- The answer names the `id` of the question, whether the device is paused now, and how many approved
  runs are still open. A run is open until GitHub says that it is completed. The worker looks up at
  most ten runs per question; the others, and those GitHub can't answer for, count as open.
- `resume` or a newer `pause` replaces a `pause` that wasn't answered yet.

A pause can't outlive its reason. It belongs to the connection, so it ends when the connection does:
after a crash, a restart or a lost network the device takes runs again as soon as it is back. It also
ends after 5 minutes unless the app renews it by sending `pause` again.

## Presence

A device is online while it has an authenticated socket and was heard from within the last 60
seconds (three missed heartbeats). An alarm closes overdue sockets with `4003`. The `pick`
endpoint asks `DeviceSession.isOnline()`.

## Reconnecting

After a network loss the device simply connects again and answers a new challenge with the same
key; no relinking. A newly authenticated socket replaces any older one, which is closed with
`4002`.

## Close codes

| Code   | Meaning                                                          |
| ------ | ---------------------------------------------------------------- |
| `1000` | Answer to a device's close without a sendable code (e.g. `1005`) |
| `1003` | Unsupported message                                              |
| `4001` | Authentication failed                                            |
| `4002` | Replaced by a newer connection                                   |
| `4003` | Timed out (handshake or heartbeat)                               |
