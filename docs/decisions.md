# Decisions

## 1. The screen reads only SQLite, and status is derived

The app writes to the database, then reads the list back. There is no `status` column:
a message reads "sent" only if it has a `seq`, which only the server gives
(`visibleMessages` in [`src/sync/store.ts`](../src/sync/store.ts)). So a queued message
cannot be labelled as sent, and a killed app comes back showing the truth.

**Rejected:** an optimistic in-memory list, saved to disk on the side. Two copies of
the truth drift apart exactly when the network is bad.

## 2. The sender makes the id, the server stores each id once

A resend carries the same id, so the server answers with the seq it already gave
(`store` in [`server/chat.ts`](../server/chat.ts)). The client can then retry as often
as it likes.

**Rejected:** server-made ids, with duplicates guessed from text and time. Two
identical "ok" messages are normal.

## 3. The cursor is the last seq with no hole before it

"Give me everything after N" is only safe if nothing up to N is missing. The cursor
moves in the same transaction as the messages, and a contact message beyond a hole
stays hidden until the hole is filled (`advanceCursor` in
[`src/sync/store.ts`](../src/sync/store.ts)).

**Rejected:** the highest seq seen, or a "since" timestamp. One message that arrives
early moves the mark past the ones still missing, and they are never asked for again.
The random test fails at once with this change
([evidence](evidence/break-check.txt)).

## 4. One unacknowledged message at a time

The next queued message is sent only after the server answered the one before
(`pump` in [`src/sync/engine.ts`](../src/sync/engine.ts)). The server's order is then
the writing order, whatever gets lost.

**Rejected:** sending the whole queue at once. It is faster, but if one frame is lost
a later message takes its place
([evidence](evidence/break-check.txt)). The cost of this choice is one round trip per
queued message.

## 5. Incoming frames are written in batches

Frames are collected for 50 ms, then written in one transaction followed by one list
update. It is safe because the cursor commits with the messages: if the app dies with
frames still in memory, the cursor has not moved and they are fetched again.

**Rejected:** one transaction and one update per message, which the app can still do
(tap the stats line) so the two can be compared. Also rejected: a debounce that
restarts on every frame, which never writes while a stream keeps coming.
