/**
 * Read-only `list_remote_servers` chat tool: the machines a thread can run on,
 * with each one's sandbox capacity (see `servers/server-list.ts`).
 */

import { defineTool } from '@plusplusoneplusplus/coc-agent-sdk';
import { LIST_REMOTE_SERVERS_DESCRIPTION, type ServerListRow } from '../servers/server-list';

export const LIST_REMOTE_SERVERS_TOOL_NAME = 'list_remote_servers';

/** `projectDefault`: the calling project's "Run chats on" server id, marked on its row. */
export function createListRemoteServersTool(listServers: () => Promise<ServerListRow[]>, projectDefault?: () => string | undefined) {
    const tool = defineTool<Record<string, never>>(LIST_REMOTE_SERVERS_TOOL_NAME, {
        description: LIST_REMOTE_SERVERS_DESCRIPTION,
        parameters: { type: 'object', properties: {} },
        handler: async (): Promise<{ servers: ServerListRow[] } | { error: string }> => {
            try {
                const servers = await listServers();
                const defaultId = projectDefault?.();
                return { servers: defaultId ? servers.map(row => row.id === defaultId ? { ...row, projectDefault: true } : row) : servers };
            } catch (err) {
                return { error: err instanceof Error ? err.message : String(err) };
            }
        },
    });
    return { tool };
}
