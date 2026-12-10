import { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View, useColorScheme } from 'react-native';
import { parseServerUrl } from '../core/server';

interface Props {
  initialUrl?: string;
  onConnect: (serverUrl: string) => void;
}

export function ConnectScreen({ initialUrl, onConnect }: Props) {
  const dark = useColorScheme() === 'dark';
  const [url, setUrl] = useState(initialUrl ?? '');
  const [error, setError] = useState<string>();
  const colors = dark ? darkColors : lightColors;

  const connect = () => {
    try {
      onConnect(parseServerUrl(url));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <View style={[styles.screen, { backgroundColor: colors.bg }]}>
      <Text style={[styles.title, { color: colors.text }]}>Connect to CoC</Text>
      <Text style={[styles.hint, { color: colors.muted }]}>
        Enter your CoC server's address, usually its Dev Tunnel URL. You sign in to the tunnel with the Microsoft or GitHub account that owns it.
      </Text>
      <TextInput
        style={[styles.input, { color: colors.text, borderColor: colors.border }]}
        placeholder="https://my-pc-4000.usw2.devtunnels.ms"
        placeholderTextColor="#9ca3af"
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        returnKeyType="go"
        value={url}
        onChangeText={text => { setUrl(text); setError(undefined); }}
        onSubmitEditing={connect}
      />
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Pressable accessibilityRole="button" style={styles.button} onPress={connect}>
        <Text style={styles.buttonText}>Open dashboard</Text>
      </Pressable>
    </View>
  );
}

const lightColors = { bg: '#ffffff', text: '#111827', muted: '#4b5563', border: '#d1d5db' };
const darkColors = { bg: '#1e1e1e', text: '#f3f4f6', muted: '#9ca3af', border: '#4b5563' };

const styles = StyleSheet.create({
  screen: { flex: 1, justifyContent: 'center', gap: 16, paddingHorizontal: 24 },
  title: { fontSize: 24, fontWeight: '600' },
  hint: { fontSize: 14, lineHeight: 20 },
  input: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 12, paddingVertical: 12, fontSize: 16 },
  error: { color: '#dc2626', fontSize: 14 },
  button: { alignItems: 'center', borderRadius: 6, backgroundColor: '#2563eb', paddingVertical: 12 },
  buttonText: { color: '#ffffff', fontWeight: '500', fontSize: 16 },
});
