/**
 * `update_remote_server` chat tool: run an action (today only `reconnect`) on
 * this machine's link to a remote CoC server (see `servers/server-actions.ts`).
 */

import { UPDATE_REMOTE_SERVER_DESCRIPTION, type UpdateRemoteServer } from '../servers/server-actions';
import { nativeTool } from './native-tool';

export function createUpdateRemoteServerTool(updateServer: UpdateRemoteServer) {
    const tool = nativeTool<{ server: string; action: string }>('update_remote_server', {
        served: true,
        description: UPDATE_REMOTE_SERVER_DESCRIPTION,
        host: { 'servers.update': updateServer },
    });
    return { tool };
}
