/**
 * Read-only `list_remote_servers` chat tool: the machines a thread can run on,
 * with each one's sandbox capacity (see `servers/server-list.ts`).
 */

import { LIST_REMOTE_SERVERS_DESCRIPTION, type ServerListRow } from '../servers/server-list';
import { nativeTool } from './native-tool';

/** `projectDefault`: the calling project's "Run chats on" server id, marked on its row. */
export function createListRemoteServersTool(listServers: () => Promise<ServerListRow[]>, projectDefault?: () => string | undefined) {
    const tool = nativeTool<Record<string, never>>('list_remote_servers', {
        description: LIST_REMOTE_SERVERS_DESCRIPTION,
        host: { 'servers.list': listServers, 'servers.projectDefault': () => projectDefault?.() },
    });
    return { tool };
}
