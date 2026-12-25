// Connects the sync engine to expo-sqlite, a WebSocket and React.
import { randomUUID } from 'expo-crypto';
import { openDatabaseAsync } from 'expo-sqlite';
import { useEffect, useState } from 'react';

import { SyncEngine } from '../sync/engine.ts';
import { createSocket } from '../sync/socket.ts';
import type { ChatMessage } from '../sync/store.ts';

// On an emulator or a USB phone, `adb reverse tcp:4104 tcp:4104` makes this reach the computer.
const SERVER_URL = process.env.EXPO_PUBLIC_SERVER_URL ?? 'ws://127.0.0.1:4104';

export type Chat = { engine: SyncEngine; messages: ChatMessage[]; online: boolean };

export function useChat(): Chat | null {
  const [engine, setEngine] = useState<SyncEngine | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [online, setOnline] = useState(false);

  useEffect(() => {
    let stop = () => {};
    let cancelled = false;

    (async () => {
      const db = await openDatabaseAsync('chat.db');
      await db.execAsync('PRAGMA journal_mode = WAL');
      const socket = createSocket(SERVER_URL, {
        onOpen: () => {
          setOnline(true);
          void engine.connected();
        },
        onClose: () => {
          setOnline(false);
          engine.disconnected();
        },
        onFrame: (frame) => engine.receive(frame),
      });
      const engine = new SyncEngine({
        db,
        link: socket,
        newId: randomUUID,
        now: Date.now,
        schedule: setTimeout,
        onMessages: setMessages,
        onError: (error) => console.error('sync failed', error),
      });
      await engine.start();
      if (cancelled) return;
      setEngine(engine);
      socket.open();
      const ticker = setInterval(() => engine.tick(), 500);
      stop = () => {
        clearInterval(ticker);
        socket.close();
      };
    })().catch((error) => console.error('could not start the chat', error));

    return () => {
      cancelled = true;
      stop();
    };
  }, []);

  return engine && { engine, messages, online };
}
