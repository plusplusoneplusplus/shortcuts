import type { ServerConnection } from '../core/connection';

const KEY = 'coc.connection';

export async function loadConnection(): Promise<ServerConnection | undefined> {
  const raw = globalThis.localStorage?.getItem(KEY);
  return raw ? (JSON.parse(raw) as ServerConnection) : undefined;
}

export async function saveConnection(connection: ServerConnection | undefined): Promise<void> {
  if (connection) globalThis.localStorage?.setItem(KEY, JSON.stringify(connection));
  else globalThis.localStorage?.removeItem(KEY);
}
