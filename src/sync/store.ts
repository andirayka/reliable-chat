import type { Sender, ServerMessage } from '../protocol.ts';

/** The part of expo-sqlite's database that the store needs. Tests implement it with node:sqlite. */
export interface Db {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, ...params: (string | number | null)[]): Promise<{ changes: number | bigint }>;
  getAllAsync<T>(sql: string, ...params: (string | number | null)[]): Promise<T[]>;
  getFirstAsync<T>(sql: string, ...params: (string | number | null)[]): Promise<T | null>;
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
}

export type Status = 'queued' | 'sent' | 'delivered' | 'failed' | 'received';

export type ChatMessage = {
  id: string;
  seq: number | null;
  sender: Sender;
  text: string;
  status: Status;
};

const NEXT_POSITION = '(SELECT COALESCE(MAX(position), 0) + 1 FROM messages)';

export async function migrate(db: Db) {
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,               -- made by the sender; this is what stops duplicates
      seq INTEGER UNIQUE,                -- NULL until the server has stored the message
      sender TEXT NOT NULL,
      text TEXT NOT NULL,
      failed INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL          -- local order, for messages without a seq
    );
    CREATE TABLE IF NOT EXISTS sync_state (
      only_row INTEGER PRIMARY KEY CHECK (only_row = 1),
      cursor INTEGER NOT NULL,           -- every seq up to here is stored, with no holes
      delivered_seq INTEGER NOT NULL     -- the contact has received my messages up to here
    );
    INSERT OR IGNORE INTO sync_state VALUES (1, 0, 0);
  `);
}

/**
 * What the screen shows. Status is derived, so a message can only read "sent"
 * after the server has given it a seq. A contact message that arrived ahead of
 * a hole stays hidden until the hole is filled.
 */
export function visibleMessages(db: Db) {
  return db.getAllAsync<ChatMessage>(`
    SELECT id, seq, sender, text,
      CASE
        WHEN sender = 'contact' THEN 'received'
        WHEN seq <= delivered_seq THEN 'delivered'
        WHEN seq IS NOT NULL THEN 'sent'
        WHEN failed THEN 'failed'
        ELSE 'queued'
      END AS status
    FROM messages, sync_state
    WHERE seq IS NULL OR seq <= cursor OR sender = 'me'
    ORDER BY seq IS NULL, seq, position
  `);
}

export async function cursor(db: Db) {
  const row = await db.getFirstAsync<{ cursor: number }>('SELECT cursor FROM sync_state');
  return row!.cursor;
}

export async function addOutgoing(db: Db, id: string, text: string) {
  await db.runAsync(
    `INSERT INTO messages (id, sender, text, position) VALUES (?, 'me', ?, ${NEXT_POSITION})`,
    id,
    text,
  );
}

export function nextQueued(db: Db) {
  return db.getFirstAsync<{ id: string; text: string }>(
    `SELECT id, text FROM messages
     WHERE sender = 'me' AND seq IS NULL AND failed = 0
     ORDER BY position LIMIT 1`,
  );
}

/** Safe to call twice with the same message, or with my own message coming back. */
export async function saveFromServer(db: Db, m: ServerMessage) {
  await db.runAsync(
    `INSERT INTO messages (id, seq, sender, text, position) VALUES (?, ?, ?, ?, ${NEXT_POSITION})
     ON CONFLICT (id) DO UPDATE SET seq = excluded.seq, failed = 0`,
    m.id,
    m.seq,
    m.sender,
    m.text,
  );
}

export async function acknowledge(db: Db, id: string, seq: number) {
  await db.runAsync('UPDATE messages SET seq = ?, failed = 0 WHERE id = ? AND seq IS NULL', seq, id);
}

export async function markFailed(db: Db, id: string) {
  await db.runAsync('UPDATE messages SET failed = 1 WHERE id = ? AND seq IS NULL', id);
}

/** A retried message goes to the back of the queue, with the same id. */
export async function requeue(db: Db, id: string) {
  await db.runAsync(
    `UPDATE messages SET failed = 0, position = ${NEXT_POSITION} WHERE id = ? AND failed = 1`,
    id,
  );
}

/** Returns whether this was news. Pings repeat the same value every few seconds. */
export async function markDelivered(db: Db, deliveredSeq: number) {
  const { changes } = await db.runAsync(
    'UPDATE sync_state SET delivered_seq = ? WHERE delivered_seq < ?',
    deliveredSeq,
    deliveredSeq,
  );
  return Number(changes) > 0;
}

/** Moves the cursor to the end of the unbroken run that starts after it. */
export async function advanceCursor(db: Db) {
  const from = await cursor(db);
  const next = await db.getFirstAsync('SELECT 1 FROM messages WHERE seq = ?', from + 1);
  if (!next) return;
  await db.runAsync(
    `UPDATE sync_state SET cursor = (
       SELECT MIN(seq) FROM messages AS m
       WHERE seq > ? AND NOT EXISTS (SELECT 1 FROM messages WHERE seq = m.seq + 1)
     )`,
    from,
  );
}
