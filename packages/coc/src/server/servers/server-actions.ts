/**
 * `update_remote_server`: run an action on this machine's link to a registered
 * remote CoC server. `reconnect` is the only action today; it re-establishes
 * the SSH forward or `devtunnel connect` (the Servers page's Reconnect) and
 * then probes health once. It never restarts the remote CoC or touches its
 * sandboxes. New actions add a member to {@link REMOTE_SERVER_ACTIONS}.
 */

import type { RemoteServerHealth, RemoteServerRuntime } from '@plusplusoneplusplus/coc-shared/coc';
import { LOCAL_SERVER_ROW_ID, toConnection, type ServerConnection, type ServerListRow } from './server-list';
import type { RemoteServerSource } from './workspace-directory';

export const REMOTE_SERVER_ACTIONS = ['reconnect'] as const;
export type RemoteServerAction = typeof REMOTE_SERVER_ACTIONS[number];

/** Minimum gap between two actions on the same server, so a looping agent can't hammer a link. */
export const REMOTE_SERVER_ACTION_MIN_INTERVAL_MS = 30_000;

export interface RemoteServerActionResult {
    id: string;
    name: string;
    kind: ServerListRow['kind'];
    action: RemoteServerAction;
    connection: ServerConnection;
    error?: string;
}

export interface RemoteServerActionSource extends RemoteServerSource {
    reconnect(id: string): Promise<RemoteServerRuntime | undefined>;
    healthById(id: string): Promise<RemoteServerHealth | undefined>;
}

export interface ServerActionsOptions {
    remoteServers: RemoteServerActionSource;
    minIntervalMs?: number;
    now?: () => number;
}

export type UpdateRemoteServer = (server: string, action: string) => Promise<RemoteServerActionResult>;

export function createServerActions(options: ServerActionsOptions): UpdateRemoteServer {
    const minIntervalMs = options.minIntervalMs ?? REMOTE_SERVER_ACTION_MIN_INTERVAL_MS;
    const now = options.now ?? Date.now;
    const lastRun = new Map<string, number>();

    return async (serverId, action) => {
        if (!(REMOTE_SERVER_ACTIONS as readonly string[]).includes(action)) {
            throw new Error(`Unknown action "${action}". Supported: ${REMOTE_SERVER_ACTIONS.join(', ')}.`);
        }
        if (serverId === LOCAL_SERVER_ROW_ID) {
            throw new Error('"local" is this machine; actions apply only to remote servers.');
        }
        const server = options.remoteServers.list().find(s => s.id === serverId);
        if (!server) {
            throw new Error(`No remote server "${serverId}". Use list_remote_servers for ids.`);
        }
        const name = server.label || server.id;
        if (server.kind !== 'ssh' && server.kind !== 'devtunnel') {
            throw new Error(`"${name}" is reached by URL; CoC has no SSH or Dev Tunnel link to reconnect.`);
        }
        const last = lastRun.get(serverId);
        const t = now();
        if (last !== undefined && t - last < minIntervalMs) {
            const wait = Math.ceil((minIntervalMs - (t - last)) / 1000);
            throw new Error(`"${name}" had an action moments ago; try again in ${wait}s.`);
        }
        lastRun.set(serverId, t);

        const runtime = await options.remoteServers.reconnect(serverId);
        const health = await options.remoteServers.healthById(serverId).catch(() => undefined);
        const status = health?.status === 'checking' ? 'connecting' : health?.status ?? runtime?.status;
        const error = health?.status === 'online' ? undefined : health?.error ?? runtime?.lastError;
        return {
            id: serverId, name, kind: server.kind, action: action as RemoteServerAction,
            connection: toConnection(status),
            ...(error ? { error } : {}),
        };
    };
}

/** Tool description shared by the chat tool and the `/mcp` tool. */
export const UPDATE_REMOTE_SERVER_DESCRIPTION =
    'Run an action on this machine\'s link to a remote CoC server. `server` is an id from list_remote_servers (not `local`). '
    + '`action`: `reconnect` re-establishes the SSH forward or Dev Tunnel connection when the server shows `offline` or `not-connected`, '
    + 'then checks health once. It never restarts the remote server or touches its threads or sandboxes. '
    + 'Returns `connection` after the attempt and `error` if it is still not online. At most one action per server every 30s.';
