import { useState } from 'react';
import { Text, TextInput, View } from 'react-native';
import { parseConnection, type ServerConnection } from '../core/connection';
import { errorMessage } from '../core/hooks';
import { Button, ErrorText, Screen } from '../ui/primitives';

interface Props {
  initial?: ServerConnection;
  onConnect: (connection: ServerConnection) => Promise<void>;
}

const inputClass = 'rounded-md border border-gray-300 px-3 py-3 text-base text-gray-900 dark:border-gray-600 dark:text-gray-100';

export function ConnectScreen({ initial, onConnect }: Props) {
  const [url, setUrl] = useState(initial?.baseUrl ?? '');
  const [token, setToken] = useState(initial?.tunnelToken ?? '');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const connect = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await onConnect(parseConnection(url, token));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <View className="flex-1 justify-center gap-4 px-6">
        <Text className="text-2xl font-semibold text-gray-900 dark:text-gray-100">Connect to CoC</Text>
        <Text className="text-sm text-gray-600 dark:text-gray-400">
          Enter the address of a running CoC server, such as its Dev Tunnel URL, or paste a coc:// pairing link.
        </Text>
        <TextInput
          className={inputClass}
          placeholder="https://my-pc-4000.usw2.devtunnels.ms"
          placeholderTextColor="#9ca3af"
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          value={url}
          onChangeText={setUrl}
        />
        <TextInput
          className={inputClass}
          placeholder="Dev Tunnel token (optional)"
          placeholderTextColor="#9ca3af"
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          value={token}
          onChangeText={setToken}
        />
        <ErrorText message={error} />
        <Button label={busy ? 'Connecting…' : 'Connect'} onPress={connect} disabled={busy} />
      </View>
    </Screen>
  );
}
