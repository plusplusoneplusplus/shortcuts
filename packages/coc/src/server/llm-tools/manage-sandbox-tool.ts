/**
 * `manage_sandbox` chat tool: list, close or delete the sandboxes a CoC
 * server hosts, this one or a remote (see `servers/sandbox-actions.ts`).
 */

import { MANAGE_SANDBOX_DESCRIPTION, type ManageSandbox, type SandboxActionArgs } from '../servers/sandbox-actions';
import { nativeTool } from './native-tool';

export function createManageSandboxTool(manage: ManageSandbox) {
    const tool = nativeTool<SandboxActionArgs>('manage_sandbox', {
        served: true,
        description: MANAGE_SANDBOX_DESCRIPTION,
        host: { 'sandboxes.manage': manage },
    });
    return { tool };
}
