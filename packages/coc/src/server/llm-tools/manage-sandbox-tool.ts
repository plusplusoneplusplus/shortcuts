/**
 * `manage_sandbox` chat tool: list, close or delete the sandboxes a CoC
 * server hosts, this one or a remote (see `servers/sandbox-actions.ts`).
 */

import { defineTool } from '@plusplusoneplusplus/coc-agent-sdk';
import {
    MANAGE_SANDBOX_DESCRIPTION, SANDBOX_ACTIONS, type ManageSandbox, type SandboxActionArgs, type SandboxActionResult,
} from '../servers/sandbox-actions';

export const MANAGE_SANDBOX_TOOL_NAME = 'manage_sandbox';

export function createManageSandboxTool(manage: ManageSandbox) {
    const tool = defineTool<SandboxActionArgs>(MANAGE_SANDBOX_TOOL_NAME, {
        description: MANAGE_SANDBOX_DESCRIPTION,
        parameters: {
            type: 'object',
            properties: {
                server: { type: 'string', description: '`local` (default) or a remote server id from list_remote_servers.' },
                action: { type: 'string', enum: [...SANDBOX_ACTIONS] },
                sandbox: { type: 'string', description: 'Sandbox id (from list or project_threads); required for close and delete.' },
                force: { type: 'boolean', description: 'close: stop running chats first. delete: skip the lost-work check.' },
            },
            required: ['action'],
        },
        handler: async (args): Promise<SandboxActionResult | { error: string }> => {
            try {
                return await manage(args);
            } catch (err) {
                return { error: err instanceof Error ? err.message : String(err) };
            }
        },
    });
    return { tool };
}
