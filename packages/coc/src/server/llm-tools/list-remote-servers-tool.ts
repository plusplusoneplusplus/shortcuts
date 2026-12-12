/**
 * Read-only `list_remote_servers` chat tool: the machines a thread can run on,
 * with each one's sandbox capacity (see `servers/server-list.ts`).
 */

import { defineTool } from '@plusplusoneplusplus/coc-agent-sdk';
import { LIST_REMOTE_SERVERS_DESCRIPTION, type ServerListRow } from '../servers/server-list';

export const LIST_REMOTE_SERVERS_TOOL_NAME = 'list_remote_servers';

export function createListRemoteServersTool(listServers: () => Promise<ServerListRow[]>) {
    const tool = defineTool<Record<string, never>>(LIST_REMOTE_SERVERS_TOOL_NAME, {
        description: LIST_REMOTE_SERVERS_DESCRIPTION,
        parameters: { type: 'object', properties: {} },
        handler: async (): Promise<{ servers: ServerListRow[] } | { error: string }> => {
            try {
                return { servers: await listServers() };
            } catch (err) {
                return { error: err instanceof Error ? err.message : String(err) };
            }
        },
    });
    return { tool };
}
