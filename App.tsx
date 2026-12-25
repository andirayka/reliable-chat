import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import { useChat } from './src/ui/chat.ts';
import ChatScreen from './src/ui/ChatScreen';

export default function App() {
  const chat = useChat();
  return (
    <SafeAreaProvider>
      <SafeAreaView style={{ flex: 1, backgroundColor: '#ffffff' }}>
        {chat && <ChatScreen {...chat} />}
      </SafeAreaView>
      <StatusBar style="dark" />
    </SafeAreaProvider>
  );
}
