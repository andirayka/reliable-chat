// Random drops, duplicates, reordering, disconnects and restarts. The same seed
// always gives the same run. Reproduce one with: SEED=17 npm test
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_TEXT_LENGTH } from '../src/protocol.ts';
import { World } from './world.ts';

const RUNS = 300;
const STEPS = 300;

function random(seed: number) {
  // mulberry32
  let a = seed;
  return (below: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below);
  };
}

/** True at every moment, however bad the network is. */
function checkScreen(world: World) {
  const log = world.serverLog();
  const shown = world.screen;
  assert.equal(new Set(shown.map((m) => m.id)).size, shown.length, 'a message is shown twice');

  const seqs = shown.flatMap((m) => (m.seq === null ? [] : [m.seq]));
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'shown out of order');
  assert.ok(
    shown.slice(seqs.length).every((m) => m.seq === null),
    'an unsent message is shown above a sent one',
  );
  for (const m of shown) {
    if (m.seq !== null) assert.equal(log[m.seq - 1]?.id, m.id, 'the server does not have it');
  }

  const theirs = (list: { sender: string; id: string }[]) =>
    list.filter((m) => m.sender === 'contact').map((m) => m.id);
  const visible = theirs(shown);
  assert.deepEqual(visible, theirs(log).slice(0, visible.length), 'a contact message was skipped');
}

async function run(seed: number, totals: Record<string, number>) {
  const pick = random(seed);
  const world = new World();
  await world.startClient();
  const sent: string[] = [];
  const count = (name: string) => (totals[name] = (totals[name] ?? 0) + 1);

  for (let step = 0; step < STEPS; step++) {
    const roll = pick(100);
    if (roll < 10) {
      const tooLong = pick(20) === 0;
      const text = tooLong ? 'x'.repeat(MAX_TEXT_LENGTH + 1) : `hello ${step}`;
      if (!tooLong) sent.push(text);
      await world.engine.send(text);
    } else if (roll < 17) {
      world.contactSends(1 + pick(4));
    } else if (roll < 37 && world.up.length) {
      world.deliverUp(pick(world.up.length)); // any index: reordering
    } else if (roll < 57 && world.down.length) {
      world.deliverDown(pick(world.down.length));
    } else if (roll < 63) {
      const queue: unknown[] = pick(2) ? world.up : world.down;
      if (queue.length) {
        queue.splice(pick(queue.length), 1);
        count('dropped');
      }
    } else if (roll < 69) {
      const queue: unknown[] = pick(2) ? world.up : world.down;
      if (queue.length) {
        queue.push(structuredClone(queue[pick(queue.length)]));
        count('duplicated');
      }
    } else if (roll < 72) {
      world.cut();
      count('disconnects');
    } else if (roll < 78) {
      world.connect();
    } else if (roll < 80) {
      await world.startClient(pick(2) === 0);
      count('client restarts');
    } else if (roll < 82) {
      world.restartServer();
      count('server restarts');
    } else if (roll < 84) {
      world.down.push(world.server.contactReceive());
    } else {
      await world.advance(pick(1500));
    }
    await world.engine.idle();
    checkScreen(world);
  }

  await world.settle();
  assert.deepEqual(world.errors, []);
  checkScreen(world);

  const log = world.serverLog();
  assert.deepEqual(
    log.filter((m) => m.sender === 'me').map((m) => m.text),
    sent,
    'the server must have each of my messages once, in the order I wrote them',
  );
  const stored = world.screen.filter((m) => m.seq !== null);
  assert.deepEqual(
    stored.map((m) => m.id),
    log.map((m) => m.id),
    'the screen and the server differ',
  );
  for (const m of world.screen) {
    if (m.seq === null) assert.ok(m.status === 'failed' && m.text.length > MAX_TEXT_LENGTH);
    else assert.equal(m.status, m.sender === 'me' ? 'delivered' : 'received');
  }
  totals.messages = (totals.messages ?? 0) + log.length;
  totals.resends = (totals.resends ?? 0) + log.filter((m) => m.attempts > 1).length;
}

test(`client and server converge after random faults (${RUNS} seeds, ${STEPS} steps)`, async () => {
  const only = process.env.SEED ? Number(process.env.SEED) : null;
  const totals: Record<string, number> = {};
  for (let seed = only ?? 1; seed <= (only ?? RUNS); seed++) {
    try {
      await run(seed, totals);
    } catch (error) {
      console.error(`failed with SEED=${seed}`);
      throw error;
    }
  }
  console.log('injected across all runs:', JSON.stringify(totals));
});
