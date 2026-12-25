# reliable-chat

On a bad connection, a chat app can lose a message, show it twice, show it out of order, or
claim it was sent when it was not. This is a small React Native (Android) chat that does none
of those in the failure cases below, and checks each one against the server's database and
the list on the screen.

| Offline, after the app was killed and reopened | Server restored | A refused message |
| --- | --- | --- |
| <img src="docs/screenshots/2-reopened-offline.png" width="240" alt="Five queued messages while offline"> | <img src="docs/screenshots/3-recovered.png" width="240" alt="The same five messages, delivered"> | <img src="docs/screenshots/5-failed.png" width="240" alt="A message marked not sent, tap to retry"> |

The server is a **local stand-in** written for this demo, and the contact "Maya" is fake:
her messages come from a control endpoint.

## How it works

```
 screen ──reads──▶ SQLite on the phone ◀──writes── SyncEngine ◀──WebSocket──▶ Node server
   │               messages + cursor                  │                        SQLite,
   └──send(text)──────────────────────────────────────┘                        seq per conversation
```

- **Send:** insert into SQLite with a new id (`queued`), then send. One unacknowledged
  message at a time; resend after 2 s without an answer, with the same id.
- **Server:** stores each id once and gives it the next `seq`. A repeat gets the same `seq`.
- **Receive:** the client keeps a cursor, the last `seq` with no hole before it. On connect,
  and whenever it learns of a higher `seq`, it asks for everything after the cursor.
- **States:** `queued` → `sent` (server has it) → `delivered` (the stand-in contact has it),
  or `failed` (server refused it; tap to retry). The state is computed from the data, so
  nothing can read `sent` without a `seq`.

The logic is in [`src/sync`](src/sync) (engine, SQL, socket) and
[`server/chat.ts`](server/chat.ts). Reasons are in [`docs/decisions.md`](docs/decisions.md).

## Run it

Needs Node 24 or newer, the Android SDK and JDK 17. Android only.

```sh
npm ci
npm run build:apk
adb install android/app/build/outputs/apk/release/app-release.apk
npm run server                        # terminal 1, port 4104
adb reverse tcp:4104 tcp:4104
adb shell am start -n com.andirayka.reliablechat/.MainActivity

# be the contact
curl -d '{"text":"Hi"}' localhost:4104/control/contact
curl -d '{"count":20,"chaos":true}' localhost:4104/control/contact   # twice each, shuffled
# break things
curl -d '{"outage":true}' localhost:4104/control/faults              # and false to restore
curl -d '{"dropAcks":2}' localhost:4104/control/faults
curl -d '{"rejectNext":1}' localhost:4104/control/faults
```

## Verify it

```sh
npm run check              # typecheck and tests, no device needed
npm run build:apk
npm run verify:emulator    # needs one booted emulator and Maestro; DEVICE=<serial> to choose
```

`verify:emulator` installs the release APK, starts and kills its own server on port 4104,
and **clears the app's data and uninstalls it at the end** (`KEEP_APP=1` keeps it). It reads
the whole rendered list by scrolling, and compares it with the server's database file:

| Step | Failure | Checked |
| --- | --- | --- |
| 0 | none (control) | an online exchange, list equals server |
| a | server process killed, 5 messages sent, app force-stopped and reopened, server restarted | queued after reopening; each stored once, in writing order |
| b | server stores a message, drops two acknowledgements | resent, stored once, shown once |
| c | client disconnected, contact writes 30 messages | gap filled in order |
| d | 20 messages pushed twice each, shuffled | shown once each, in order |
| e | server refuses a message | `failed`, not on server, retry works |
| f | burst of 200 messages | writes and renders, batching on and off |

## Measured results

All device numbers are **emulator results**; they say nothing certain about a phone.
Android emulator `sdk_gphone64_arm64`, API 36, 720×1600, release APK (arm64-v8a),
Expo 58.1.5, React Native 0.88.2, React 19.3.0, expo-sqlite 58.0.20, on a Mac that was
running other builds and emulators at the same time. Raw output:
[log](docs/evidence/verify-emulator.log), [JSON](docs/evidence/verify-results.json).

### Burst of 200 messages

Five runs per mode, alternating, each from an empty database.

| | Batching on | Batching off |
| --- | --- | --- |
| SQLite write transactions | 1 | 200 |
| List updates (React commits) | 1 | 200 |
| Time, median (range) | 111 ms (98–128) | 1777 ms (1714–2030) |

"Time" is from the first message received to the list commit that holds the last one.
The counts were the same in every run; the times were not. Without batching, each message
costs a transaction, a read of the whole list and a React commit, and React merged none of
those commits. I did not measure which of the three takes most of the time. One write with
batching means all 200 frames arrived within one 50 ms window over `adb reverse`; a burst
spread over a longer time would cost about one write per 50 ms.

### Random test

[`test/convergence.test.ts`](test/convergence.test.ts) joins the real client engine to the
real server logic through a fake network, and runs 300 seeds of 300 random steps: sends,
contact messages, drops, duplicates, reordering, disconnects, client restarts and server
restarts. Across one run it injected 2,667 drops, 1,584 duplicates, 2,746 disconnects,
1,852 client restarts and 1,803 server restarts, and ended with 24,348 messages on the
servers, 770 of them sent more than once. It checks the screen after every step and full
convergence at the end.

I broke the logic four ways and the test failed each time, then restored it
([diffs and output](docs/evidence/break-check.txt)): no server deduplication, no client
deduplication, cursor set to the highest `seq` seen, and the whole queue sent at once.

## Not yet verified: on a real phone

Nothing here has run on a physical phone. In particular, `adb reverse` keeps working in
airplane mode, so losing a real radio connection is untested.

```sh
# 1. The scripted demo over USB (it was written and tested on an emulator only)
npm run build:apk
DEVICE=<phone serial> npm run verify:emulator

# 2. A real outage over Wi-Fi. HOST=0.0.0.0 exposes the server, control API included,
#    to your network: use a network you trust and stop it afterwards.
HOST=0.0.0.0 npm run server
EXPO_PUBLIC_SERVER_URL=ws://<computer ip>:4104 npm run build:apk
adb install -r android/app/build/outputs/apk/release/app-release.apk
```

For step 2: send a message, turn on airplane mode, send three more, swipe the app away,
open it (three should read "Queued"), turn airplane mode off, and check that all three
arrive once. Also walk out of Wi-Fi range while the contact sends messages.

## Known limits

- **No push notifications.** There is no Firebase project, so messages arrive only while
  the app is running.
- **No background sending.** Queued messages go out when the app is running and connected.
- One conversation, one user, one fake contact. "Delivered" is the server saying so 700 ms
  after storing; there is no real recipient and no read receipt.
- No accounts, no encryption. Cleartext traffic is enabled in the build so it can reach the
  local server. Do not ship that.
- Order is the order the server received messages, not the time they were typed.
- A message is safe once it is inserted. The input clears immediately, so a kill in the
  moment before the insert, or a failed insert, loses the text.
- One round trip per queued message.
- The screen reloads the whole conversation from SQLite on each change. It is fine for
  hundreds of messages; a long history needs paging.
- The client assumes the server never loses its log. If you delete `server/data`, clear the
  app's data too.
- The random test's network is not a model of TCP, and it does not simulate a crash in the
  middle of a transaction; that relies on SQLite.
- Android only. Nothing is claimed about iOS.

## License

[MIT](LICENSE)
