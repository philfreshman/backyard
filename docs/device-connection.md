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
3. Worker → device: `{"type":"ready","features":["run_refused","job_conclusion"]}`. From now on the
   device is online. `features` names what this worker can tell that older ones couldn't. It is
   missing with an older worker, and an older app ignores it.

Anything other than a valid `auth` as the first message closes the socket with `4001`. A socket
that doesn't authenticate within 10 seconds is closed with `4003`.

After `ready`:

| Direction       | Message                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------- |
| device → worker | `{"type":"ping"}` every 20 seconds; answered with `{"type":"pong"}`                             |
| worker → device | `{"type":"job","runId","jobId","repository","triggeringActor"?,"labels","image"?,"jitConfig"?}` |
| device → worker | `{"type":"job_finished","runId","jobId","outcome","detail"?}` when a job's runner exits         |
| worker → device | `{"type":"prepare","runId","repository","image"?}` after `pick` approves a run                  |
| worker → device | `{"type":"run_refused","runId","repository","reason"}` when `pick` sends a run to GitHub        |
| worker → device | `{"type":"job_status","runId","jobId","repository","action","conclusion"?}` from webhooks       |

A device ignores messages it doesn't know, so the worker can be newer than the app.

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
