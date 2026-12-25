// The server logic, with no sockets in it, so tests can drive it directly.
import type { DatabaseSync } from 'node:sqlite';
import { MAX_TEXT_LENGTH } from '../src/protocol.ts';
import type { ClientFrame, Sender, ServerFrame, ServerMessage } from '../src/protocol.ts';

const PAGE_SIZE = 100;

export class ChatServer {
  private db: DatabaseSync;
  private conversation: string;

  constructor(db: DatabaseSync, conversation = 'maya') {
    this.db = db;
    this.conversation = conversation;
    db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        conversation TEXT NOT NULL,
        seq INTEGER NOT NULL,
        id TEXT NOT NULL,
        sender TEXT NOT NULL,
        text TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 1,   -- how often the client sent it
        PRIMARY KEY (conversation, seq),
        UNIQUE (conversation, id)
      );
      CREATE TABLE IF NOT EXISTS receipts (
        conversation TEXT PRIMARY KEY,
        delivered_seq INTEGER NOT NULL
      );
    `);
  }

  handle(frame: ClientFrame): ServerFrame[] {
    switch (frame.type) {
      case 'send': {
        if (!frame.text.trim() || frame.text.length > MAX_TEXT_LENGTH) {
          return [{ type: 'reject', id: frame.id, reason: 'empty or too long' }];
        }
        return [{ type: 'ack', id: frame.id, seq: this.store('me', frame.id, frame.text) }];
      }
      case 'sync': {
        const messages = this.db
          .prepare(
            `SELECT seq, id, sender, text FROM messages
             WHERE conversation = ? AND seq > ? ORDER BY seq LIMIT ?`,
          )
          .all(this.conversation, frame.afterSeq, PAGE_SIZE) as ServerMessage[];
        return [
          { type: 'page', messages, headSeq: this.headSeq(), deliveredSeq: this.deliveredSeq() },
        ];
      }
      case 'ping':
        return [{ type: 'pong', headSeq: this.headSeq(), deliveredSeq: this.deliveredSeq() }];
    }
  }

  contactSend(id: string, text: string): ServerMessage {
    return { seq: this.store('contact', id, text), id, sender: 'contact', text };
  }

  /** The stand-in for the contact's phone receiving everything stored so far. */
  contactReceive(): ServerFrame {
    this.db
      .prepare(
        `INSERT INTO receipts VALUES (?, ?)
         ON CONFLICT (conversation) DO UPDATE SET delivered_seq = excluded.delivered_seq`,
      )
      .run(this.conversation, this.headSeq());
    return { type: 'receipt', deliveredSeq: this.deliveredSeq() };
  }

  headSeq(): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS head FROM messages WHERE conversation = ?')
      .get(this.conversation);
    return Number(row!.head);
  }

  deliveredSeq(): number {
    const row = this.db
      .prepare('SELECT delivered_seq FROM receipts WHERE conversation = ?')
      .get(this.conversation);
    return Number(row?.delivered_seq ?? 0);
  }

  /** Stores a message once. Sending the same id again returns the first seq. */
  private store(sender: Sender, id: string, text: string): number {
    const existing = this.db
      .prepare(
        `UPDATE messages SET attempts = attempts + 1
         WHERE conversation = ? AND id = ? RETURNING seq`,
      )
      .get(this.conversation, id);
    if (existing) return Number(existing.seq);

    // node:sqlite is synchronous, so nothing can run between these two statements.
    const seq = this.headSeq() + 1;
    this.db
      .prepare('INSERT INTO messages (conversation, seq, id, sender, text) VALUES (?, ?, ?, ?, ?)')
      .run(this.conversation, seq, id, sender, text);
    return seq;
  }
}
