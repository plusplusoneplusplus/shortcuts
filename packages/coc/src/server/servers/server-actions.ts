/**
 * `update_remote_server`: run an action on this machine's link to a registered
 * remote CoC server. `reconnect` is the only action today; it re-establishes
 * the SSH forward or `devtunnel connect` (the Servers page's Reconnect) and
 * then probes health once. It never restarts the remote CoC or touches its
 * sandboxes. New actions add a member to {@link REMOTE_SERVER_ACTIONS}.
 */

import { runRemoteServerOp } from '@plusplusoneplusplus/coc-native';
import type { RemoteServerHealth, RemoteServerRuntime } from '@plusplusoneplusplus/coc-shared/coc';
import type { ServerConnection, ServerListRow } from './server-list';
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
        const server = options.remoteServers.list().find(s => s.id === serverId);
        const t = now();
        const name = runRemoteServerOp<string>({
            op: 'serverAction', action, actions: REMOTE_SERVER_ACTIONS, serverId, server, last: lastRun.get(serverId), now: t, minIntervalMs,
        });
        lastRun.set(serverId, t);

        const runtime = await options.remoteServers.reconnect(serverId);
        const health = await options.remoteServers.healthById(serverId).catch(() => undefined);
        return runRemoteServerOp<RemoteServerActionResult>({ op: 'serverActionResult', server, name, action, runtime, health });
    };
}

/** Tool description shared by the chat tool and the `/mcp` tool. */
export const UPDATE_REMOTE_SERVER_DESCRIPTION =
    'Run an action on this machine\'s link to a remote CoC server. `server` is an id from list_remote_servers (not `local`). '
    + '`action`: `reconnect` re-establishes the SSH forward or Dev Tunnel connection when the server shows `offline` or `not-connected`, '
    + 'then checks health once. It never restarts the remote server or touches its threads or sandboxes. '
    + 'Returns `connection` after the attempt and `error` if it is still not online. At most one action per server every 30s.';
