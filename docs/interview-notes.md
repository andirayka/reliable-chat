# Interview notes

**1. How do you avoid duplicate messages when an acknowledgement is lost?**
The client makes the id before the first send and never changes it. The server has
`UNIQUE (conversation, id)` and answers a repeat with the original seq
([`server/chat.ts`](../server/chat.ts)). This is at-least-once sending with an
idempotent receiver, not "exactly once delivery".

**2. Why not order by timestamp?**
Phone clocks are wrong and two messages can share a millisecond. The server assigns
a sequence per conversation, so everyone sees one order. It is the order the server
received them, which for an offline message is later than when it was typed.

**3. What happens if the app is killed while messages are queued?**
They were inserted into SQLite before any send, so they are still there with no seq.
On start they show as "queued", and the outbox sends them in `position` order
([`src/sync/store.ts`](../src/sync/store.ts)). Nothing is sent while the process is
dead; that would need background work, which this app does not have.

**4. How does the client know it missed something?**
Three ways: it asks for everything after its cursor on connect; a live message whose
seq is past the cursor reveals a hole; and each ping reply carries the server's
highest seq, which finds a loss at the very end
([`src/sync/engine.ts`](../src/sync/engine.ts)).

**5. TCP already keeps order. Why handle reordering and drops at all?**
Inside one connection, yes. Across reconnects, retries and a server that fails after
storing, the client can still see repeats and holes. The random test is deliberately
harsher than TCP ([`test/world.ts`](../test/world.ts)). It is not a model of TCP.

**6. How do you know the random test is not passing by luck?**
I removed server deduplication, client deduplication, the unbroken-run cursor and the
one-at-a-time outbox, one by one. It failed each time
([`docs/evidence/break-check.txt`](evidence/break-check.txt)). Each run is seeded, so
a failure replays with `SEED=n npm test`.

**7. What did batching change, and what did it cost?**
See the measured table in the [README](../README.md#burst-of-200-messages). It costs
up to 50 ms before an incoming message appears. A batch that fails to write is rolled
back as a whole and fetched again.

**8. What would you change for production?**
Authentication and TLS; real delivery receipts from the recipient; push and background
sync; paging the local list instead of reading the whole conversation on each update;
a server database that handles several instances, where assigning a seq needs a
transaction or a per-conversation lock; and a way for the client to notice that the
server's log was reset.
