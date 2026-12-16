/**
 * Ralph launch (AutomationService.CreateAutomation `ralph.launch`; was POST /api/ralph-launch):
 * create a native interview or direct execution. Omitting entryPoint
 * preserves direct execution. Thin shared launch adapter.
 */

import { RalphOpError } from '../ralph/ralph-op-error';
import { launchRalphSession, type RalphLaunchDeps } from '../ralph/ralph-launch-service';

export type RalphLaunchRouteContext = RalphLaunchDeps;

function optionalString(value: unknown): string | undefined {
    return typeof value === 'string' && value ? value : undefined;
}

export function createRalphLaunchOps(ctx: RalphLaunchRouteContext) {
    return {
        /** Whether native interviews and approved Start are available here (was GET /api/ralph-launch/capabilities). */
        capabilities: () => ({ grilling: ctx.getRalphEnabled?.() === true, version: 1, approvedStart: ctx.getRalphEnabled?.() === true }),

        /** Launch a session from the old REST body shape. */
        async launch(body: any = {}) {
            if (body.entryPoint !== undefined && (body.processId !== undefined || body.action === 'cancel')) {
                throw new RalphOpError(400, 'entryPoint is only valid for creating a Ralph conversation');
            }
            const result = await launchRalphSession({
                goalSpec: body.goalSpec,
                autoCompact: body.autoCompact,
                entryPoint: body.entryPoint,
                requestId: body.requestId,
                spawnedFromProcessId: body.requestId ? optionalString(body.spawnedFromProcessId) : undefined,
                workspaceId: optionalString(body.workspaceId),
                folderPath: optionalString(body.folderPath),
                workingDirectory: optionalString(body.workingDirectory),
                aiSelection: body,
                worktree: body.worktree,
                title: optionalString(body.title)?.trim().slice(0, 80) || undefined,
            }, ctx);
            if (!result.ok) {throw new RalphOpError(400, result.error);}
            const { ok: _ok, ...response } = result;
            return response;
        },
    };
}
