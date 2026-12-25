// The real SyncEngine and the real ChatServer, joined by a fake network and a fake clock.
import { DatabaseSync } from 'node:sqlite';
import { ChatServer } from '../server/chat.ts';
import type { ClientFrame, ServerFrame } from '../src/protocol.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import type { ChatMessage, Db } from '../src/sync/store.ts';

export function nodeDb(db = new DatabaseSync(':memory:')): Db {
  return {
    execAsync: async (sql) => db.exec(sql),
    runAsync: async (sql, ...params) => db.prepare(sql).run(...params),
    getAllAsync: async <T>(sql: string, ...params: (string | number | null)[]) =>
      db.prepare(sql).all(...params) as T[],
    getFirstAsync: async <T>(sql: string, ...params: (string | number | null)[]) =>
      (db.prepare(sql).get(...params) as T | undefined) ?? null,
    async withTransactionAsync(task) {
      db.exec('BEGIN');
      try {
        await task();
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

export class World {
  now = 0;
  clientSql = new DatabaseSync(':memory:'); // stays when the client "restarts"
  serverSql = new DatabaseSync(':memory:'); // stays when the server "restarts"
  server = new ChatServer(this.serverSql);
  engine!: SyncEngine;
  up: ClientFrame[] = [];
  down: ServerFrame[] = [];
  online = false;
  screen: ChatMessage[] = [];
  publishes = 0;
  errors: unknown[] = [];
  private timers: { at: number; job: () => void }[] = [];
  private ids = 0;

  /** Starts the app, or restarts it: memory and pending timers are lost, the database is not. */
  async startClient(batching = true) {
    this.cut();
    this.timers = [];
    this.engine = new SyncEngine({
      db: nodeDb(this.clientSql),
      link: {
        send: (frame) => void (this.online && this.up.push(frame)),
        reconnect: () => {
          this.cut();
          this.connect();
        },
      },
      newId: () => `mine-${++this.ids}`,
      now: () => this.now,
      schedule: (job, ms) => this.timers.push({ at: this.now + ms, job }),
      onMessages: (messages) => {
        this.screen = messages;
        this.publishes++;
      },
      onError: (error) => this.errors.push(error),
    });
    this.engine.batching = batching;
    await this.engine.start();
  }

  restartServer() {
    this.cut();
    this.server = new ChatServer(this.serverSql);
  }

  connect() {
    if (this.online) return;
    this.online = true;
    void this.engine.connected();
  }

  /** Drops the connection and everything in flight. */
  cut() {
    this.online = false;
    this.up = [];
    this.down = [];
    this.engine?.disconnected();
  }

  contactSends(count: number) {
    for (let i = 0; i < count; i++) {
      const id = `contact-${++this.ids}`;
      const message = this.server.contactSend(id, id);
      if (this.online) this.down.push({ type: 'message', message });
    }
  }

  deliverUp(index = 0) {
    const [frame] = this.up.splice(index, 1);
    if (frame) this.down.push(...this.server.handle(frame));
  }

  deliverDown(index = 0) {
    const [frame] = this.down.splice(index, 1);
    if (frame) this.engine.receive(frame);
  }

  async advance(ms: number) {
    this.now += ms;
    const due = this.timers.filter((t) => t.at <= this.now);
    this.timers = this.timers.filter((t) => t.at > this.now);
    due.forEach((t) => t.job());
    this.engine.tick();
    await this.engine.idle();
  }

  /** A healthy network: deliver everything in order until nothing is left to do. */
  async settle() {
    this.connect();
    for (let round = 0; round < 100; round++) {
      await this.engine.idle();
      while (this.up.length) this.deliverUp();
      while (this.down.length) this.deliverDown();
      await this.advance(500);
    }
    this.down.push(this.server.contactReceive());
    this.deliverDown();
    await this.advance(500);
  }

  serverLog() {
    return this.serverSql
      .prepare('SELECT seq, id, sender, text, attempts FROM messages ORDER BY seq')
      .all() as { seq: number; id: string; sender: string; text: string; attempts: number }[];
  }
}
