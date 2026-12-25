import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_TEXT_LENGTH } from '../src/protocol.ts';
import { TIMING } from '../src/sync/engine.ts';
import { World } from './world.ts';

async function onlineWorld(batching = true) {
  const world = new World();
  await world.startClient(batching);
  world.connect();
  await exchange(world);
  return world;
}

/** Delivers everything in flight, both ways, in order. */
async function exchange(world: World) {
  for (let i = 0; i < 20; i++) {
    await world.engine.idle();
    while (world.up.length) world.deliverUp();
    while (world.down.length) world.deliverDown();
    await world.advance(TIMING.batchMs);
  }
}

const view = (world: World) => world.screen.map((m) => `${m.seq ?? '-'} ${m.text} ${m.status}`);

test('a message is queued, then sent, then delivered', async () => {
  const world = await onlineWorld();
  await world.engine.send('hi');
  assert.deepEqual(view(world), ['- hi queued']);
  world.deliverUp();
  world.deliverDown();
  await world.advance(TIMING.batchMs);
  assert.deepEqual(view(world), ['1 hi sent']);
  world.down.push(world.server.contactReceive());
  await exchange(world);
  assert.deepEqual(view(world), ['1 hi delivered']);
});

test('offline messages survive a restart and arrive once, in order', async () => {
  const world = new World();
  await world.startClient();
  for (const text of ['one', 'two', 'three']) await world.engine.send(text);
  await world.startClient(); // the process is killed
  assert.deepEqual(view(world), ['- one queued', '- two queued', '- three queued']);
  world.connect();
  await exchange(world);
  assert.deepEqual(world.serverLog().map((m) => m.text), ['one', 'two', 'three']);
  assert.deepEqual(view(world), ['1 one sent', '2 two sent', '3 three sent']);
});

test('a lost acknowledgement causes a resend, not a duplicate', async () => {
  const world = await onlineWorld();
  await world.engine.send('only once');
  world.deliverUp();
  world.down = []; // the server stored it, the answer is gone
  await world.advance(TIMING.ackTimeoutMs - 1);
  assert.equal(world.up.filter((f) => f.type === 'send').length, 0, 'resent too early');
  await world.advance(1);
  assert.equal(world.up.filter((f) => f.type === 'send').length, 1);
  await exchange(world);
  assert.deepEqual(world.serverLog().map((m) => [m.text, m.attempts]), [['only once', 2]]);
  assert.deepEqual(view(world), ['1 only once sent']);
});

test('a message ahead of a hole stays hidden until the hole is filled', async () => {
  const world = await onlineWorld();
  world.contactSends(3);
  world.down.splice(0, 2); // only the third one arrives
  world.deliverDown();
  await world.advance(TIMING.batchMs);
  assert.deepEqual(view(world), []);
  await world.advance(TIMING.resyncMs);
  await exchange(world);
  assert.deepEqual(world.screen.map((m) => m.seq), [1, 2, 3]);
});

test('a gap bigger than one page is fetched completely', async () => {
  const world = new World();
  await world.startClient();
  world.contactSends(250);
  world.connect();
  await exchange(world);
  assert.deepEqual(world.screen.map((m) => m.seq), Array.from({ length: 250 }, (_, i) => i + 1));
});

test('a tail lost on a live connection is found by the next ping', async () => {
  const world = await onlineWorld();
  world.contactSends(2);
  world.down = [];
  await world.advance(TIMING.pingMs);
  await exchange(world);
  assert.equal(world.screen.length, 2);
});

test('a refused message is failed, does not block the queue, and can be retried', async () => {
  const world = await onlineWorld();
  await world.engine.send('x'.repeat(MAX_TEXT_LENGTH + 1));
  await world.engine.send('next');
  await exchange(world);
  assert.deepEqual(
    world.screen.map((m) => [m.seq, m.status]),
    [
      [1, 'sent'],
      [null, 'failed'],
    ],
  );
  await world.engine.retry(world.screen[1].id);
  assert.equal(world.screen[1].status, 'queued');
});

test('the longest allowed message is accepted and blank text is ignored', async () => {
  const world = await onlineWorld();
  await world.engine.send('   ');
  assert.equal(world.screen.length, 0);
  await world.engine.send('x'.repeat(MAX_TEXT_LENGTH));
  await exchange(world);
  assert.equal(world.screen[0].status, 'sent');
});

test('a silent connection is dropped and reopened', async () => {
  const world = await onlineWorld();
  await world.engine.send('hello?');
  world.up = [];
  // The server never answers, so nothing is heard past the limit.
  await world.advance(TIMING.deadAfterMs + 1);
  await world.engine.idle();
  assert.deepEqual(world.up.map((f) => f.type), ['sync', 'send']);
});

test('sequence numbers are per conversation', async () => {
  const { ChatServer } = await import('../server/chat.ts');
  const world = new World();
  const maya = world.server;
  const budi = new ChatServer(world.serverSql, 'budi');
  maya.contactSend('a', 'a');
  maya.contactSend('b', 'b');
  assert.equal(budi.contactSend('a', 'a').seq, 1);
});

test('pings on a quiet connection do not redraw the screen', async () => {
  const world = await onlineWorld();
  await world.engine.send('hi');
  await exchange(world);
  const before = world.publishes;
  for (let i = 0; i < 3; i++) {
    await world.advance(TIMING.pingMs);
    await exchange(world);
  }
  assert.equal(world.publishes, before);
});

test('batching writes a burst in one transaction instead of one per message', async () => {
  const measured: Record<string, { writes: number; screenUpdates: number }> = {};
  for (const batching of [true, false]) {
    const world = await onlineWorld(batching);
    const before = world.publishes;
    world.contactSends(200);
    while (world.down.length) world.deliverDown();
    await world.advance(TIMING.batchMs);
    assert.equal(world.screen.length, 200);
    measured[batching ? 'batched' : 'unbatched'] = {
      writes: world.engine.stats.writes,
      screenUpdates: world.publishes - before,
    };
  }
  assert.deepEqual(measured, {
    batched: { writes: 1, screenUpdates: 1 },
    unbatched: { writes: 200, screenUpdates: 200 },
  });
});
