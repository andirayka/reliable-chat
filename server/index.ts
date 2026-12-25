// Local stand-in for a chat backend. WebSocket for the app, HTTP "/control" for
// the demo and the tests to play the contact and to break the network.
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WebSocket, WebSocketServer } from 'ws';
import type { ClientFrame, ServerFrame, ServerMessage } from '../src/protocol.ts';
import { ChatServer } from './chat.ts';

const port = Number(process.env.PORT ?? 4104);
const dbPath = process.env.DB_PATH ?? 'server/data/chat.db';
mkdirSync(dirname(dbPath), { recursive: true });
const chat = new ChatServer(new DatabaseSync(dbPath));

const faults = { outage: false, dropAcks: 0, rejectNext: 0 };
const counters = { droppedAcks: 0, rejected: 0 };
const sockets = new WebSocketServer({ noServer: true });

const push = (socket: WebSocket, frame: ServerFrame) => {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
};
const broadcast = (frame: ServerFrame) => sockets.clients.forEach((socket) => push(socket, frame));

sockets.on('connection', (socket) => {
  socket.on('message', (data) => {
    const frame = JSON.parse(String(data)) as ClientFrame;
    // While acks are being dropped, pings go unanswered too. Otherwise the client could
    // learn about the message from a gap request and never need to resend it.
    if (frame.type === 'ping' && faults.dropAcks > 0) return;
    if (frame.type === 'send' && faults.rejectNext > 0) {
      faults.rejectNext -= 1;
      counters.rejected += 1;
      return push(socket, { type: 'reject', id: frame.id, reason: 'fault injection' });
    }
    for (const reply of chat.handle(frame)) {
      if (reply.type === 'ack') {
        // Stored. The contact receives it whether or not the sender hears the answer.
        setTimeout(() => broadcast(chat.contactReceive()), 700);
        if (faults.dropAcks > 0) {
          faults.dropAcks -= 1;
          counters.droppedAcks += 1;
          continue;
        }
      }
      push(socket, reply);
    }
  });
});

function shuffle<T>(items: T[]) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

/** The contact writes `count` messages. With `chaos`, each is pushed twice, shuffled. */
function contactBurst(count: number, label: string, chaos: boolean) {
  const messages: ServerMessage[] = [];
  for (let i = 1; i <= count; i++) {
    messages.push(chat.contactSend(randomUUID(), count === 1 ? label : `${label} ${i}`));
  }
  const pushed = chaos ? shuffle([...messages, ...messages]) : messages;
  for (const message of pushed) broadcast({ type: 'message', message });
  return { pushedSeqs: pushed.map((m) => m.seq), clients: sockets.clients.size };
}

async function readJson(request: IncomingMessage) {
  let body = '';
  for await (const chunk of request) body += chunk;
  return body ? JSON.parse(body) : {};
}

const http = createServer(async (request, response) => {
  let result: unknown;
  if (request.url === '/control/contact') {
    const { count = 1, text = 'Hello from Maya', chaos = false } = await readJson(request);
    result = contactBurst(count, text, chaos);
  } else if (request.url === '/control/faults') {
    Object.assign(faults, await readJson(request));
    if (faults.outage) sockets.clients.forEach((socket) => socket.terminate());
    result = faults;
  } else if (request.url === '/control/state') {
    result = { clients: sockets.clients.size, faults, counters, headSeq: chat.headSeq() };
  } else {
    response.statusCode = 404;
  }
  response.setHeader('content-type', 'application/json');
  // The verify script blocks for long stretches and would reuse a connection that has timed out.
  response.setHeader('connection', 'close');
  response.end(JSON.stringify(result ?? null));
});

http.on('upgrade', (request, socket, head) => {
  if (faults.outage) return socket.destroy();
  sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit('connection', ws, request));
});

// Loopback by default: the emulator or phone reaches it through `adb reverse`.
// HOST=0.0.0.0 opens it, control API included, to everyone on your network.
const host = process.env.HOST ?? '127.0.0.1';
http.listen(port, host, () => {
  chat.contactReceive();
  console.log(`chat server on ${host}:${port}, database ${dbPath}`);
});
