import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Linking, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { parseServerUrl } from './src/core/server';
import { loadServerUrl, saveServerUrl } from './src/platform/storage';
import { ConnectScreen } from './src/screens/ConnectScreen';
import { DashboardScreen } from './src/screens/DashboardScreen';

export default function App() {
  const [ready, setReady] = useState(false);
  const [serverUrl, setServerUrl] = useState<string>();
  const [picking, setPicking] = useState(false);

  const open = useCallback((url: string) => {
    void saveServerUrl(url);
    setServerUrl(url);
    setPicking(false);
  }, []);

  useEffect(() => {
    // A coc://connect?url=… link (e.g. from a QR code) wins over the saved server.
    const fromLink = (link: string | null | undefined) => {
      // Only coc:// links: on web the initial URL is the page itself, and dev builds see exp:// URLs.
      if (!link?.toLowerCase().startsWith('coc://')) return false;
      try { open(parseServerUrl(link)); return true; } catch { return false; }
    };
    const sub = Linking.addEventListener('url', event => { fromLink(event.url); });
    void Linking.getInitialURL()
      .then(async link => { if (!fromLink(link)) setServerUrl(await loadServerUrl()); })
      .catch(() => undefined)
      .finally(() => setReady(true));
    return () => sub.remove();
  }, [open]);

  let screen;
  if (!ready) screen = <View style={{ flex: 1, justifyContent: 'center' }}><ActivityIndicator /></View>;
  else if (!serverUrl || picking) screen = <ConnectScreen initialUrl={serverUrl} onConnect={open} />;
  else screen = <DashboardScreen serverUrl={serverUrl} onSwitchServer={() => setPicking(true)} />;

  return (
    <SafeAreaProvider>
      <StatusBar style="auto" />
      {screen}
    </SafeAreaProvider>
  );
}
