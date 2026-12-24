/**
 * `manage_sandbox` chat tool: list, close or delete the sandboxes a CoC
 * server hosts, this one or a remote (see `servers/sandbox-actions.ts`).
 */

import type { ManageSandbox, SandboxActionArgs } from '../servers/sandbox-actions';
import { nativeTool } from './native-tool';

export function createManageSandboxTool(manage: ManageSandbox) {
    const tool = nativeTool<SandboxActionArgs>('manage_sandbox', {
        served: true,
        host: { 'sandboxes.manage': manage },
    });
    return { tool };
}
