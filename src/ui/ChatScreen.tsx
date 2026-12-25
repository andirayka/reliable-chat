import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  KeyboardAvoidingView,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import Bubble from './Bubble';
import type { Chat } from './chat.ts';

/** `count`: commits of a new message list. `shownAt`: when the newest incoming one was committed. */
type Renders = { count: number; received: number; shownAt: number };
const NO_RENDERS: Renders = { count: 0, received: 0, shownAt: 0 };

export default function ChatScreen({ engine, messages, online }: Chat) {
  const [draft, setDraft] = useState('');
  // Read by the stats line.
  const renders = useRef<Renders>(NO_RENDERS);
  useLayoutEffect(() => {
    const { count, received, shownAt } = renders.current;
    const incoming = engine.stats.received > received;
    renders.current = {
      count: count + 1,
      received: engine.stats.received,
      shownAt: incoming ? Date.now() : shownAt,
    };
  }, [engine, messages]);

  const newestFirst = useMemo(() => [...messages].reverse(), [messages]);
  const queued = messages.filter((m) => m.status === 'queued').length;
  const retry = useCallback((id: string) => void engine.retry(id), [engine]);

  function send() {
    void engine.send(draft);
    setDraft('');
  }

  return (
    <KeyboardAvoidingView behavior="padding" style={styles.screen}>
      <View style={styles.header}>
        <View>
          <Text style={styles.name}>Maya</Text>
          <Text style={styles.sub}>Demo contact</Text>
        </View>
        <Text style={[styles.pill, online ? styles.on : styles.off]}>
          {online ? 'Online' : 'Offline'}
        </Text>
      </View>
      <Text testID="summary" style={[styles.summary, queued > 0 && styles.waiting]}>
        {messages.length} {messages.length === 1 ? 'message' : 'messages'} · {queued} queued
      </Text>
      <Stats engine={engine} renders={renders} />

      <FlatList
        testID="list"
        inverted
        data={newestFirst}
        keyExtractor={(m) => m.id}
        renderItem={({ item }) => <Bubble message={item} onRetry={retry} />}
        keyboardShouldPersistTaps="handled"
      />

      <View style={styles.composer}>
        <TextInput
          testID="input"
          style={styles.input}
          value={draft}
          onChangeText={setDraft}
          onSubmitEditing={send}
          submitBehavior="submit"
          placeholder="Message"
          placeholderTextColor="#55555f"
        />
        <Pressable testID="send" style={styles.send} onPress={send}>
          <Text style={styles.sendText}>Send</Text>
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  );
}

/** Burst measurement. Each tap switches batching and starts counting from zero. */
function Stats({ engine, renders }: { engine: Chat['engine']; renders: React.RefObject<Renders> }) {
  const measuring = useRef(false);
  const read = useCallback(() => {
    const mode = `Batching ${engine.batching ? 'ON' : 'OFF'}`;
    if (!measuring.current) return `${mode} · tap to switch and measure`;
    const { received, writes, firstAt } = engine.stats;
    const ms = received ? renders.current.shownAt - firstAt : 0;
    return `${mode} · in ${received} · writes ${writes} · renders ${renders.current.count} · ${ms} ms`;
  }, [engine, renders]);
  const [line, setLine] = useState(read);

  useEffect(() => {
    const timer = setInterval(() => setLine(read()), 500);
    return () => clearInterval(timer);
  }, [read]);

  function toggle() {
    measuring.current = true;
    engine.batching = !engine.batching;
    engine.stats = { received: 0, writes: 0, firstAt: 0 };
    renders.current = NO_RENDERS;
    setLine(read());
  }

  return (
    <Pressable testID="stats" onPress={toggle}>
      <Text style={styles.stats}>{line}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#ffffff' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  name: { fontSize: 28, fontWeight: '800', color: '#0b0b0f' },
  sub: { fontSize: 14, color: '#44444c' },
  pill: {
    fontSize: 18,
    fontWeight: '800',
    color: '#ffffff',
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 16,
    overflow: 'hidden',
  },
  on: { backgroundColor: '#0a6b2d' },
  off: { backgroundColor: '#9a3b00' },
  summary: {
    fontSize: 18,
    fontWeight: '700',
    color: '#0b0b0f',
    backgroundColor: '#f2f2f6',
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  waiting: { backgroundColor: '#fff1cc' },
  stats: { fontSize: 12, color: '#44444c', paddingHorizontal: 16, paddingVertical: 6 },
  composer: {
    flexDirection: 'row',
    gap: 8,
    padding: 10,
    borderTopWidth: 1,
    borderTopColor: '#d0d0d8',
  },
  input: {
    flex: 1,
    fontSize: 20,
    color: '#0b0b0f',
    borderWidth: 2,
    borderColor: '#8a8a94',
    borderRadius: 24,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  send: {
    justifyContent: 'center',
    paddingHorizontal: 20,
    borderRadius: 24,
    backgroundColor: '#1d4ed8',
  },
  sendText: { color: '#ffffff', fontSize: 18, fontWeight: '800' },
});
