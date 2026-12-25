// What the emulator check needs from adb and Maestro.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

export const APP = 'com.andirayka.reliablechat';
export const DEVICE =
  process.env.DEVICE ?? process.env.ANDROID_SERIAL ?? 'emulator-5554';

export function adb(...args: string[]) {
  return execFileSync('adb', ['-s', DEVICE, ...args], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

export function screenshot(path: string) {
  writeFileSync(path, execFileSync('adb', ['-s', DEVICE, 'exec-out', 'screencap', '-p'], { maxBuffer: 32 * 1024 * 1024 }));
}

export function maestro(flow: string, env: Record<string, string> = {}) {
  const vars = Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
  try {
    execFileSync('maestro', ['--device', DEVICE, 'test', ...vars, `.maestro/${flow}`], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } catch (error) {
    const output = error as { stdout?: string; stderr?: string };
    throw new Error(`Maestro flow ${flow} failed\n${output.stdout}\n${output.stderr}`);
  }
}

type Node = { text: string; desc: string; id: string; x: number; y: number };

const unescape = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');

/** Everything on screen right now. */
export function nodes(): Node[] {
  let xml = '';
  for (let attempt = 0; attempt < 5 && !xml.includes('<hierarchy'); attempt++) {
    try {
      xml = adb('exec-out', 'uiautomator', 'dump', '/dev/tty');
    } catch {
      // uiautomator can be briefly busy, for example right after Maestro exits.
    }
  }
  if (!xml.includes('<hierarchy')) throw new Error('could not read the screen');
  return [...xml.matchAll(/<node [^>]*?\/?>/g)].map(([tag]) => {
    const attr = (name: string) => unescape(tag.match(new RegExp(` ${name}="([^"]*)"`))?.[1] ?? '');
    const [x1, y1, x2, y2] = attr('bounds').match(/\d+/g)!.map(Number);
    return {
      text: attr('text'),
      desc: attr('content-desc'),
      id: attr('resource-id'),
      x: (x1 + x2) / 2,
      y: (y1 + y2) / 2,
    };
  });
}

export async function waitFor<T>(what: string, probe: () => T | undefined | false, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const found = probe();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(300);
  }
}

export const textMatching = (pattern: RegExp) => nodes().find((n) => pattern.test(n.text))?.text;

export function tap(node: { x: number; y: number }) {
  adb('shell', 'input', 'tap', String(Math.round(node.x)), String(Math.round(node.y)));
}

export type Row = { who: string; seq: string; status: string; text: string };

const rowsOnScreen = () =>
  nodes()
    .sort((a, b) => a.y - b.y)
    .flatMap((n) => {
      const m = n.desc.match(/^(You|Maya), (\d+|no number), (\w+): (.*)$/s);
      return m ? [{ who: m[1], seq: m[2], status: m[3], text: m[4] }] : [];
    });

/**
 * The whole rendered list, oldest first, read by scrolling through it. Screens
 * are joined on their overlap, so a row the app draws twice is kept twice.
 */
export function renderedList(): Row[] {
  const list = nodes().find((n) => n.id.endsWith('list'))!;
  const swipe = (dy: number) =>
    adb('shell', 'input', 'swipe', ...[list.x, list.y - dy / 2, list.x, list.y + dy / 2, 500].map((n) => String(Math.round(n))));
  const same = (a: Row[], b: Row[]) => JSON.stringify(a) === JSON.stringify(b);
  const step = list.y * 0.45; // well under one screen of the list, so screens overlap

  // To the oldest message: fast swipes until the screen stops changing.
  let screen = rowsOnScreen();
  for (;;) {
    for (let i = 0; i < 3; i++) swipe(step * 1.3);
    const next = rowsOnScreen();
    if (same(next, screen)) break;
    screen = next;
  }

  const all = [...screen];
  for (;;) {
    swipe(-step);
    const next = rowsOnScreen();
    if (same(next, screen)) return all;
    let overlap = Math.min(all.length, next.length);
    while (overlap > 0 && !same(all.slice(-overlap), next.slice(0, overlap))) overlap--;
    if (all.length && !overlap) throw new Error('scrolled too far: two screens share no row');
    all.push(...next.slice(overlap));
    screen = next;
  }
}
