import type { ClientFrame, ServerFrame, ServerMessage } from '../protocol.ts';
import * as store from './store.ts';
import type { ChatMessage, Db } from './store.ts';

export const TIMING = {
  batchMs: 50, // incoming frames are collected this long, then written together
  ackTimeoutMs: 2000, // resend a message that was not acknowledged
  resyncMs: 1000, // at most one gap request per this period
  pingMs: 3000,
  deadAfterMs: 10000, // nothing heard for this long: the socket is dead
};

export type Link = {
  send(frame: ClientFrame): void;
  reconnect(): void;
};

export type EngineDeps = {
  db: Db;
  link: Link;
  newId: () => string;
  now: () => number;
  schedule: (job: () => void, ms: number) => void;
  onMessages: (messages: ChatMessage[]) => void;
  onError: (error: unknown) => void;
};

/** Keeps the local database in step with the server. The screen reads only the database. */
export class SyncEngine {
  batching = true;
  /** For measuring bursts: messages received, and transactions that wrote them. */
  stats = { received: 0, writes: 0, firstAt: 0 };

  private deps: EngineDeps;
  private queue: Promise<unknown> = Promise.resolve();
  private inbox: ServerFrame[] = [];
  private online = false;
  private inFlight: { id: string; text: string; sentAt: number } | null = null;
  private headSeq = 0; // highest seq the server is known to have
  private syncedAt = 0;
  private pingedAt = 0;
  private heardAt = 0;

  constructor(deps: EngineDeps) {
    this.deps = deps;
  }

  start() {
    return this.run(async () => {
      await store.migrate(this.deps.db);
      await this.publish();
    });
  }

  send(text: string) {
    const body = text.trim();
    if (!body) return this.queue;
    return this.run(async () => {
      // Saved before anything touches the network, so it survives a killed process.
      await store.addOutgoing(this.deps.db, this.deps.newId(), body);
      await this.publish();
      await this.pump();
    });
  }

  retry(id: string) {
    return this.run(async () => {
      await store.requeue(this.deps.db, id);
      await this.publish();
      await this.pump();
    });
  }

  connected() {
    this.online = true;
    this.inFlight = null;
    this.heardAt = this.pingedAt = this.deps.now();
    return this.run(async () => {
      await this.requestSync();
      await this.pump();
    });
  }

  disconnected() {
    this.online = false;
    this.inFlight = null;
  }

  receive(frame: ServerFrame) {
    this.heardAt = this.deps.now();
    if (frame.type === 'message' || (frame.type === 'page' && frame.messages.length)) {
      this.stats.firstAt ||= this.heardAt;
    }
    if (!this.batching) {
      void this.run(() => this.apply([frame]));
      return;
    }
    this.inbox.push(frame);
    if (this.inbox.length > 1) return; // a flush is already scheduled
    this.deps.schedule(() => {
      void this.run(() => this.apply(this.inbox.splice(0)));
    }, TIMING.batchMs);
  }

  /** Called about twice a second. All retrying happens here. */
  tick() {
    if (!this.online) return;
    const now = this.deps.now();
    if (now - this.heardAt > TIMING.deadAfterMs) {
      this.deps.link.reconnect();
      return;
    }
    if (now - this.pingedAt >= TIMING.pingMs) {
      this.pingedAt = now;
      this.deps.link.send({ type: 'ping' });
    }
    if (this.inFlight && now - this.inFlight.sentAt >= TIMING.ackTimeoutMs) {
      this.inFlight.sentAt = now;
      this.deps.link.send({ type: 'send', id: this.inFlight.id, text: this.inFlight.text });
    }
    void this.run(async () => {
      if (this.headSeq > (await store.cursor(this.deps.db))) await this.requestSync(TIMING.resyncMs);
    });
  }

  /** Resolves when the database work queued so far is done. */
  idle() {
    return this.queue;
  }

  /** All database work runs one job at a time, so transactions never overlap. */
  private run(job: () => Promise<void>) {
    this.queue = this.queue.then(job).catch(this.deps.onError);
    return this.queue;
  }

  private async apply(frames: ServerFrame[]) {
    const { db } = this.deps;
    const incoming: ServerMessage[] = [];
    let changed = false;
    let morePages = false;

    // Messages and the cursor commit together: a crash keeps both or neither.
    await db.withTransactionAsync(async () => {
      for (const frame of frames) {
        switch (frame.type) {
          case 'message':
            incoming.push(frame.message);
            break;
          case 'page': {
            incoming.push(...frame.messages);
            const last = frame.messages.at(-1);
            if (last && last.seq < frame.headSeq) morePages = true;
            this.headSeq = Math.max(this.headSeq, frame.headSeq);
            changed = (await store.markDelivered(db, frame.deliveredSeq)) || changed;
            break;
          }
          case 'pong':
            this.headSeq = Math.max(this.headSeq, frame.headSeq);
            changed = (await store.markDelivered(db, frame.deliveredSeq)) || changed;
            break;
          case 'receipt':
            changed = (await store.markDelivered(db, frame.deliveredSeq)) || changed;
            break;
          case 'ack':
            await store.acknowledge(db, frame.id, frame.seq);
            this.headSeq = Math.max(this.headSeq, frame.seq);
            this.settle(frame.id);
            changed = true;
            break;
          case 'reject':
            await store.markFailed(db, frame.id);
            this.settle(frame.id);
            changed = true;
            break;
        }
      }
      for (const message of incoming) {
        await store.saveFromServer(db, message);
        this.headSeq = Math.max(this.headSeq, message.seq);
        this.settle(message.id);
      }
      await store.advanceCursor(db);
    });

    if (incoming.length > 0) {
      this.stats.received += incoming.length;
      this.stats.writes += 1;
      changed = true;
    }
    if (changed) await this.publish();

    if (morePages) await this.requestSync();
    else if (this.headSeq > (await store.cursor(db))) await this.requestSync(TIMING.resyncMs);
    await this.pump();
  }

  private settle(id: string) {
    if (this.inFlight?.id === id) this.inFlight = null;
  }

  private async requestSync(minGapMs = 0) {
    const now = this.deps.now();
    if (!this.online || now - this.syncedAt < minGapMs) return;
    this.syncedAt = now;
    this.deps.link.send({ type: 'sync', afterSeq: await store.cursor(this.deps.db) });
  }

  /**
   * Sends one queued message and waits for its answer before the next one, so a
   * lost frame can never let a later message take an earlier place.
   */
  private async pump() {
    if (!this.online || this.inFlight) return;
    const next = await store.nextQueued(this.deps.db);
    if (!next || !this.online || this.inFlight) return;
    this.inFlight = { ...next, sentAt: this.deps.now() };
    this.deps.link.send({ type: 'send', id: next.id, text: next.text });
  }

  private async publish() {
    this.deps.onMessages(await store.visibleMessages(this.deps.db));
  }
}
