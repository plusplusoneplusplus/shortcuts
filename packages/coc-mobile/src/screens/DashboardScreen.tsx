import { useCallback, useEffect, useRef, useState, type ComponentType, type RefAttributes } from 'react';
import { BackHandler, Linking, Pressable, StyleSheet, Text, View, useColorScheme } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView as RNWebView, type WebViewProps } from 'react-native-webview';
import { opensExternally, serverLabel, SKIP_TUNNEL_WARNING_HEADERS } from '../core/server';

// react-native-webview types the class as `Component<WebViewProps & P>` with
// `P = undefined`, which collapses its props to `never` under TS 6.
type WebViewHandle = RNWebView<object>;
const WebView = RNWebView as unknown as ComponentType<WebViewProps & RefAttributes<WebViewHandle>>;

interface Props {
  serverUrl: string;
  onSwitchServer: () => void;
}

/**
 * The CoC dashboard itself, served by the server through its Dev Tunnel.
 * Tunnel sign-in, the dashboard's REST calls, its `/ws` socket and SSE
 * streams all run inside the WebView with the tunnel's sign-in cookie.
 */
export function DashboardScreen({ serverUrl, onSwitchServer }: Props) {
  const webView = useRef<WebViewHandle>(null);
  const canGoBack = useRef(false);
  const insets = useSafeAreaInsets();
  const dark = useColorScheme() === 'dark';
  const [error, setError] = useState<string>();
  const [reloadKey, setReloadKey] = useState(0);

  // Android back: page history first, then the server picker.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (canGoBack.current) webView.current?.goBack();
      else onSwitchServer();
      return true;
    });
    return () => sub.remove();
  }, [onSwitchServer]);

  const openWindow = useCallback((targetUrl: string) => {
    if (opensExternally(targetUrl, serverUrl)) {
      void Linking.openURL(targetUrl);
    } else {
      // Dashboard pop-outs have no second window on a phone: show them in place.
      webView.current?.injectJavaScript(`window.location.assign(${JSON.stringify(targetUrl)}); true;`);
    }
  }, [serverUrl]);

  const bar = dark ? styles.barDark : styles.barLight;

  return (
    <View style={[styles.screen, { paddingTop: insets.top }, bar]}>
      <View style={[styles.bar, bar]}>
        <Text style={[styles.host, { color: dark ? '#9ca3af' : '#4b5563' }]} numberOfLines={1}>{serverLabel(serverUrl)}</Text>
        <Pressable accessibilityRole="button" onPress={onSwitchServer} hitSlop={10}>
          <Text style={styles.link}>Servers</Text>
        </Pressable>
      </View>
      {error ? (
        <View style={styles.errorBox}>
          <Text style={[styles.errorTitle, { color: dark ? '#f3f4f6' : '#111827' }]}>Can't reach the server</Text>
          <Text style={styles.errorText}>{error}</Text>
          <Pressable accessibilityRole="button" onPress={() => { setError(undefined); setReloadKey(k => k + 1); }}>
            <Text style={styles.link}>Try again</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={onSwitchServer}>
            <Text style={styles.link}>Change server</Text>
          </Pressable>
        </View>
      ) : (
        <WebView
          key={reloadKey}
          ref={webView}
          style={styles.web}
          source={{ uri: serverUrl, headers: SKIP_TUNNEL_WARNING_HEADERS }}
          // Keep the tunnel sign-in cookie across launches.
          sharedCookiesEnabled
          thirdPartyCookiesEnabled
          domStorageEnabled
          javaScriptEnabled
          allowsBackForwardNavigationGestures
          pullToRefreshEnabled
          allowsInlineMediaPlayback
          setSupportMultipleWindows
          onOpenWindow={event => openWindow(event.nativeEvent.targetUrl)}
          onNavigationStateChange={state => { canGoBack.current = state.canGoBack; }}
          onError={event => setError(event.nativeEvent.description || 'The page failed to load.')}
          // iOS can kill the page in the background; reload instead of showing a blank view.
          onContentProcessDidTerminate={() => webView.current?.reload()}
          onRenderProcessGone={() => setReloadKey(k => k + 1)}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  barLight: { backgroundColor: '#ffffff' },
  barDark: { backgroundColor: '#1e1e1e' },
  bar: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 12, paddingVertical: 6 },
  host: { flex: 1, fontSize: 12 },
  link: { color: '#2563eb', fontSize: 14, fontWeight: '500' },
  web: { flex: 1 },
  errorBox: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 14, padding: 24 },
  errorTitle: { fontSize: 18, fontWeight: '600' },
  errorText: { color: '#6b7280', textAlign: 'center' },
});
