import * as SecureStore from 'expo-secure-store';

const KEY = 'coc.serverUrl';

export async function loadServerUrl(): Promise<string | undefined> {
  return (await SecureStore.getItemAsync(KEY)) ?? undefined;
}

export async function saveServerUrl(url: string | undefined): Promise<void> {
  if (url) await SecureStore.setItemAsync(KEY, url);
  else await SecureStore.deleteItemAsync(KEY);
}
