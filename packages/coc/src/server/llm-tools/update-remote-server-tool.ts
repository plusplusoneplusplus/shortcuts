/**
 * `update_remote_server` chat tool: run an action (today only `reconnect`) on
 * this machine's link to a remote CoC server (see `servers/server-actions.ts`).
 */

import { defineTool } from '@plusplusoneplusplus/coc-agent-sdk';
import {
    REMOTE_SERVER_ACTIONS, UPDATE_REMOTE_SERVER_DESCRIPTION, type RemoteServerActionResult, type UpdateRemoteServer,
} from '../servers/server-actions';

export const UPDATE_REMOTE_SERVER_TOOL_NAME = 'update_remote_server';

export function createUpdateRemoteServerTool(updateServer: UpdateRemoteServer) {
    const tool = defineTool<{ server: string; action: string }>(UPDATE_REMOTE_SERVER_TOOL_NAME, {
        description: UPDATE_REMOTE_SERVER_DESCRIPTION,
        parameters: {
            type: 'object',
            properties: {
                server: { type: 'string', description: 'A remote server id from list_remote_servers.' },
                action: { type: 'string', enum: [...REMOTE_SERVER_ACTIONS] },
            },
            required: ['server', 'action'],
        },
        handler: async (args): Promise<RemoteServerActionResult | { error: string }> => {
            try {
                return await updateServer(args.server, args.action);
            } catch (err) {
                return { error: err instanceof Error ? err.message : String(err) };
            }
        },
    });
    return { tool };
}
