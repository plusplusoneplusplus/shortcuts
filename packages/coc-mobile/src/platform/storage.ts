import * as SecureStore from 'expo-secure-store';
import type { ServerConnection } from '../core/connection';

const KEY = 'coc.connection';

/** The tunnel token is a credential, so it lives in the Keychain / Keystore. */
export async function loadConnection(): Promise<ServerConnection | undefined> {
  const raw = await SecureStore.getItemAsync(KEY);
  return raw ? (JSON.parse(raw) as ServerConnection) : undefined;
}

export async function saveConnection(connection: ServerConnection | undefined): Promise<void> {
  if (connection) await SecureStore.setItemAsync(KEY, JSON.stringify(connection));
  else await SecureStore.deleteItemAsync(KEY);
}
