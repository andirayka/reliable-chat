import { memo } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';

import type { ChatMessage, Status } from '../sync/store.ts';

const STATUS_TEXT: Record<Status, string> = {
  queued: 'Queued',
  sent: 'Sent ✓',
  delivered: 'Delivered ✓✓',
  failed: 'Not sent · tap to retry',
  received: '',
};

function Bubble({ message, onRetry }: { message: ChatMessage; onRetry: (id: string) => void }) {
  const { id, seq, sender, text, status } = message;
  const mine = sender === 'me';
  const dark = status === 'sent' || status === 'delivered';
  return (
    <Pressable
      accessible
      // The emulator check reads this to know what is really on screen.
      accessibilityLabel={`${mine ? 'You' : 'Maya'}, ${seq ?? 'no number'}, ${status}: ${text}`}
      disabled={status !== 'failed'}
      onPress={() => onRetry(id)}
      style={[styles.bubble, mine ? styles.mine : styles.theirs, mine && styles[status as 'sent']]}>
      <Text style={[styles.text, dark && styles.light]}>{text}</Text>
      {mine && <Text style={[styles.status, dark && styles.light]}>{STATUS_TEXT[status]}</Text>}
    </Pressable>
  );
}

// Every read from the database makes new objects, so compare what is drawn.
export default memo(
  Bubble,
  (a, b) =>
    a.message.id === b.message.id &&
    a.message.seq === b.message.seq &&
    a.message.status === b.message.status &&
    a.message.text === b.message.text,
);

const styles = StyleSheet.create({
  bubble: {
    maxWidth: '82%',
    marginHorizontal: 12,
    marginVertical: 4,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 18,
    borderWidth: 2,
    borderColor: 'transparent',
  },
  theirs: { alignSelf: 'flex-start', backgroundColor: '#e8e8ee' },
  mine: { alignSelf: 'flex-end' },
  queued: { backgroundColor: '#fff1cc', borderColor: '#a86500', borderStyle: 'dashed' },
  sent: { backgroundColor: '#1d4ed8' },
  delivered: { backgroundColor: '#1d4ed8' },
  failed: { backgroundColor: '#ffe0e0', borderColor: '#b00020' },
  text: { fontSize: 20, color: '#0b0b0f' },
  status: { fontSize: 14, fontWeight: '700', color: '#0b0b0f', alignSelf: 'flex-end' },
  light: { color: '#ffffff' },
});
