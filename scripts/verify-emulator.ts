// The failure-and-recovery demo, on a real release build. Needs a booted emulator,
// Maestro, and an APK from `npm run build:apk`. Writes docs/evidence and docs/screenshots.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import * as device from './device.ts';
import { adb, APP, maestro, waitFor } from './device.ts';

const PORT = 4104;
const APK = process.env.APK ?? 'android/app/build/outputs/apk/release/app-release.apk';
const URL = `http://127.0.0.1:${PORT}`;
const LOG = 'docs/evidence/verify-emulator.log';

mkdirSync('.verify', { recursive: true });
mkdirSync('docs/evidence', { recursive: true });
mkdirSync('docs/screenshots', { recursive: true });
writeFileSync(LOG, '');
const log = (line: string) => {
  console.log(line);
  appendFileSync(LOG, line + '\n');
};

// ---- the local server, as a real process that can be killed ----

let server: ChildProcess | null = null;
let dbPath = '';

async function startServer(name: string, fresh = false) {
  dbPath = `.verify/${name}.db`;
  if (fresh) for (const suffix of ['', '-journal', '-wal']) rmSync(dbPath + suffix, { force: true });
  const child = spawn(process.execPath, ['server/index.ts'], {
    env: { ...process.env, PORT: String(PORT), DB_PATH: dbPath },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  server = child;
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once('data', () => resolve());
    child.once('exit', (code) => reject(new Error(`server exited with ${code}`)));
  });
}

async function killServer() {
  const child = server!;
  server = null;
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await gone;
}

async function control(path: string, body: object = {}) {
  const response = await fetch(`${URL}/control/${path}`, { method: 'POST', body: JSON.stringify(body) });
  return response.json() as Promise<any>;
}

type ServerRow = { seq: number; id: string; sender: string; text: string; attempts: number };

/** Read straight from the server's database file, not through the server. */
function serverRows() {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db.prepare('SELECT seq, id, sender, text, attempts FROM messages ORDER BY seq').all() as ServerRow[];
  db.close();
  return rows;
}

// ---- assertions on the phone ----

const summary = () => device.textMatching(/^\d+ messages · \d+ queued$/);
const pill = () => device.textMatching(/^(Online|Offline)$/);

/** Waits until every message is settled, then compares the whole rendered list with the server. */
async function expectPhoneMatchesServer(label: string) {
  await waitFor('the phone to hold as many messages as the server, none queued', () => {
    return summary() === `${serverRows().length} messages · 0 queued`;
  });
  await sleep(1000); // let the last delivery receipt arrive
  const expected = serverRows().map((m) => ({
    who: m.sender === 'me' ? 'You' : 'Maya',
    seq: String(m.seq),
    status: m.sender === 'me' ? 'delivered' : 'received',
    text: m.text,
  }));
  const rendered = device.renderedList();
  assert.deepEqual(rendered, expected);
  log(`  PASS ${label}: the rendered list equals the server database, ${rendered.length} rows in order`);
}

const results: Record<string, unknown> = {};

function launch() {
  adb('shell', 'am', 'start', '-W', '-n', `${APP}/.MainActivity`);
}

async function run() {
  const prop = (name: string) => adb('shell', 'getprop', name).trim();
  const version = (name: string) => JSON.parse(readFileSync(`node_modules/${name}/package.json`, 'utf8')).version;
  results.environment = {
    date: new Date().toISOString(),
    device: `${prop('ro.product.model')} (emulator: ${prop('ro.kernel.qemu') === '1'})`,
    screen: adb('shell', 'wm', 'size').trim(),
    apiLevel: Number(prop('ro.build.version.sdk')),
    build: 'release APK, arm64-v8a',
    versions: Object.fromEntries(['expo', 'react-native', 'react', 'expo-sqlite', 'ws'].map((n) => [n, version(n)])),
    node: process.version,
    maestro: execFileSync('maestro', ['--version'], { encoding: 'utf8' }).trim().split('\n').at(-1),
  };
  log(JSON.stringify(results.environment));

  adb('install', '-r', APK);
  adb('shell', 'pm', 'clear', APP);
  adb('reverse', `tcp:${PORT}`, `tcp:${PORT}`);
  await startServer('demo', true);

  log('\n0. control: an online exchange');
  maestro('control.yaml');
  await control('contact', { text: 'Hi Andi, this is Maya' });
  await waitFor('the reply', () => summary() === '2 messages · 0 queued');
  device.screenshot('docs/screenshots/1-online.png');
  await expectPhoneMatchesServer('control');

  log('\na. server unreachable, app process killed, app reopened, server restored');
  await killServer();
  await assert.rejects(fetch(`${URL}/control/state`), 'the server must really be unreachable');
  log('  server process killed: its port refuses connections');
  await waitFor('Offline', () => pill() === 'Offline');
  maestro('offline-send.yaml');
  await waitFor('5 queued', () => summary() === '7 messages · 5 queued');
  assert.equal(serverRows().length, 2);

  const pidBefore = adb('shell', 'pidof', APP).trim();
  adb('shell', 'am', 'force-stop', APP);
  assert.throws(() => adb('shell', 'pidof', APP), 'the app process must be gone');
  launch();
  await waitFor('the restored outbox', () => summary() === '7 messages · 5 queued' && pill() === 'Offline');
  const pidAfter = adb('shell', 'pidof', APP).trim();
  assert.notEqual(pidAfter, pidBefore);
  log(`  app process ${pidBefore} killed, reopened as ${pidAfter}: 5 messages still queued`);
  const offlineView = device.renderedList().slice(2);
  assert.deepEqual(
    offlineView.map((r) => `${r.seq} ${r.status} ${r.text}`),
    [1, 2, 3, 4, 5].map((n) => `no number queued Offline ${n}`),
  );
  device.screenshot('docs/screenshots/2-reopened-offline.png');

  await startServer('demo');
  await expectPhoneMatchesServer('after restore');
  const offline = serverRows().filter((m) => m.text.startsWith('Offline '));
  assert.deepEqual(offline.map((m) => [m.seq, m.text]), [1, 2, 3, 4, 5].map((n) => [n + 2, `Offline ${n}`]));
  assert.equal(new Set(offline.map((m) => m.id)).size, 5);
  log(`  PASS server has each offline message exactly once, seq 3..7 in writing order`);
  results.a = { serverRows: offline };
  device.screenshot('docs/screenshots/3-recovered.png');

  log('\nb. the server stores a message but drops the acknowledgement');
  await control('faults', { dropAcks: 2 });
  maestro('send.yaml', { TEXT: 'Did you get this' });
  await waitFor('two dropped acks or a resend', () => serverRows().some((m) => m.text === 'Did you get this' && m.attempts >= 2));
  await expectPhoneMatchesServer('lost acknowledgement');
  const lost = serverRows().filter((m) => m.text === 'Did you get this');
  const { counters } = await control('state');
  assert.equal(lost.length, 1);
  assert.ok(lost[0].attempts >= 2 && counters.droppedAcks >= 1);
  await control('faults', { dropAcks: 0 });
  log(`  PASS ${counters.droppedAcks} ack(s) dropped, sent ${lost[0].attempts} times, stored once`);
  results.b = { droppedAcks: counters.droppedAcks, serverRow: lost[0] };

  log('\nc. the contact writes while the phone is disconnected');
  await control('faults', { outage: true });
  await waitFor('Offline', () => pill() === 'Offline');
  const gap = await control('contact', { count: 30, text: 'while you were away' });
  assert.equal(gap.clients, 0, 'nobody may be connected while these are written');
  const before = serverRows().length - 30;
  assert.equal(summary(), `${before} messages · 0 queued`);
  log(`  30 messages stored with 0 clients connected; the phone still shows ${before}`);
  await control('faults', { outage: false });
  await expectPhoneMatchesServer('gap fill');
  device.screenshot('docs/screenshots/4-gap-filled.png');

  log('\nd. every event pushed twice and out of order');
  const chaos = await control('contact', { count: 20, text: 'shuffled', chaos: true });
  assert.equal(chaos.clients, 1);
  assert.equal(chaos.pushedSeqs.length, 40);
  assert.notDeepEqual(chaos.pushedSeqs, [...chaos.pushedSeqs].sort((a: number, b: number) => a - b));
  log(`  pushed seq order: ${chaos.pushedSeqs.join(' ')}`);
  await expectPhoneMatchesServer('duplicated and reordered');
  results.d = chaos;

  log('\ne. the server refuses a message, then accepts the retry');
  await control('faults', { rejectNext: 1 });
  maestro('send.yaml', { TEXT: 'Refuse me once' });
  const failed = await waitFor('the failed bubble', () =>
    device.nodes().find((n) => n.desc === 'You, no number, failed: Refuse me once'),
  );
  assert.equal(serverRows().filter((m) => m.text === 'Refuse me once').length, 0);
  device.screenshot('docs/screenshots/5-failed.png');
  device.tap(failed);
  await waitFor('the retry', () => serverRows().some((m) => m.text === 'Refuse me once'));
  await expectPhoneMatchesServer('retry');
  results.serverAtEnd = serverRows().map((m) => [m.seq, m.sender, m.text, m.attempts]);
  await killServer();

  log('\nf. a burst of 200 incoming messages, each run from an empty database');
  const bursts: object[] = [];
  for (const mode of ['ON', 'OFF', 'OFF', 'ON', 'ON', 'OFF', 'OFF', 'ON', 'ON', 'OFF']) {
    adb('shell', 'am', 'force-stop', APP);
    adb('shell', 'pm', 'clear', APP);
    await startServer('burst', true);
    launch();
    await waitFor('Online', () => pill() === 'Online');
    // Each tap flips batching and zeroes the counters. It starts ON: tap once for OFF, twice for ON.
    const stats = await waitFor('the stats line', () => device.nodes().find((n) => n.text.startsWith('Batching ')));
    for (let i = 0; i < (mode === 'OFF' ? 1 : 2); i++) device.tap(stats);
    await waitFor(`zeroed counters, batching ${mode}`, () =>
      device.textMatching(new RegExp(`^Batching ${mode} · in 0 · writes 0 · renders 0`)),
    );
    await control('contact', { count: 200, text: 'burst' });
    await waitFor('200 messages', () => summary() === '200 messages · 0 queued', 120000);
    await sleep(1500);
    const line = device.textMatching(/^Batching /)!;
    const [received, writes, renders, ms] = line.match(/\d+/g)!.map(Number);
    assert.equal(received, 200);
    bursts.push({ batching: mode, received, writes, renders, ms });
    log(`  ${line}`);
    await killServer();
  }
  results.bursts = bursts;
  log('\nALL CHECKS PASSED');
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server?.kill('SIGKILL');
    process.exit(1);
  });
}

try {
  await run();
  writeFileSync('docs/evidence/verify-results.json', JSON.stringify(results, null, 2) + '\n');
} catch (error) {
  device.screenshot('.verify/failure.png');
  log(`FAILED: ${(error as Error).stack}`);
  process.exitCode = 1;
} finally {
  if (server) await killServer();
  if (!process.env.KEEP_APP) adb('uninstall', APP);
  adb('reverse', '--remove', `tcp:${PORT}`);
}
