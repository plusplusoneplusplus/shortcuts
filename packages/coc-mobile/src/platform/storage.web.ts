const KEY = 'coc.serverUrl';

export async function loadServerUrl(): Promise<string | undefined> {
  return globalThis.localStorage?.getItem(KEY) ?? undefined;
}

export async function saveServerUrl(url: string | undefined): Promise<void> {
  if (url) globalThis.localStorage?.setItem(KEY, url);
  else globalThis.localStorage?.removeItem(KEY);
}
