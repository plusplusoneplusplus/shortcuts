/**
 * The old `/api/workspaces/:ws/ralph-sessions/*`, `/api/ralph-launch` and
 * `/api/processes/:id/{ralph-start,ralph-start/approval,promote-to-ralph}`
 * wire, served in tests by the Ralph ops that AutomationService's Ralph sessions use now. The REST routes are
 * gone; this keeps the Ralph suites' HTTP scenarios running against the same
 * logic: a RalphOpError answers with its status and `{ error }`.
 */

import { sendError, sendJSON, parseBody } from '../../../src/server/core/api-handler';
import { RalphOpError } from '../../../src/server/ralph/ralph-op-error';
import { createRalphSessionReadOps, type RalphSessionRouteContext } from '../../../src/server/routes/ralph-session-ops';
import { createRalphContinueOps } from '../../../src/server/routes/ralph-continue-ops';
import { createRalphNewLoopOps } from '../../../src/server/routes/ralph-new-loop-ops';
import { createRalphResumeOps } from '../../../src/server/routes/ralph-resume-ops';
import { createRalphInputOps, type RalphInputRouteContext } from '../../../src/server/routes/ralph-input-ops';
import { createRalphSubmitOps } from '../../../src/server/routes/ralph-submit-ops';
import { createRalphMaxIterationsOps } from '../../../src/server/routes/ralph-max-iterations-ops';
import { createRalphLaunchOps } from '../../../src/server/routes/ralph-launch-ops';
import { createRalphStartOps } from '../../../src/server/routes/ralph-start-ops';
import { createRalphGrillingApprovalOps } from '../../../src/server/routes/ralph-grilling-approval-ops';
import { createRalphPromoteOps } from '../../../src/server/routes/ralph-promote-ops';
import type { Route } from '../../../src/server/types';

type Op = (workspaceId: string, sessionId: string, body: any) => Promise<unknown>;

function post(routes: Route[], suffix: string, run: Op, readBody = true): void {
    routes.push({
        method: 'POST',
        pattern: new RegExp(`^/api/workspaces/([^/]+)/ralph-sessions/([^/]+)/${suffix}$`),
        handler: async (req, res, match) => {
            let body: unknown = {};
            if (readBody) {
                try { body = await parseBody(req); } catch { return sendError(res, 400, 'Invalid JSON'); }
            }
            try {
                sendJSON(res, 200, await run(decodeURIComponent(match![1]), decodeURIComponent(match![2]), body ?? {}));
            } catch (error) {
                if (error instanceof RalphOpError) {return sendError(res, error.status, error.message);}
                throw error;
            }
        },
    });
}

export function registerRalphSessionRoutes(routes: Route[], ctx: RalphSessionRouteContext): void {
    const ops = createRalphSessionReadOps(ctx);
    routes.push({
        method: 'GET', pattern: /^\/api\/workspaces\/([^/]+)\/ralph-sessions\/attention$/,
        handler: async (_req, res, match) => sendJSON(res, 200, { count: await ops.countAwaitingInput(decodeURIComponent(match![1])) }),
    });
    routes.push({
        method: 'GET', pattern: /^\/api\/workspaces\/([^/]+)\/ralph-sessions\/([^/]+)$/,
        handler: async (_req, res, match) => {
            try {
                sendJSON(res, 200, await ops.getSession(decodeURIComponent(match![1]), decodeURIComponent(match![2])));
            } catch (error) {
                if (error instanceof RalphOpError) {return sendError(res, error.status, error.message);}
                throw error;
            }
        },
    });
}

export function registerRalphContinueRoutes(routes: Route[], ctx: Parameters<typeof createRalphContinueOps>[0]): void {
    post(routes, 'continue', createRalphContinueOps(ctx).continueSession);
}

export function registerRalphNewLoopRoutes(routes: Route[], ctx: Parameters<typeof createRalphNewLoopOps>[0]): void {
    post(routes, 'new-loop', createRalphNewLoopOps(ctx).startNewLoop);
}

export function registerRalphResumeRoutes(routes: Route[], ctx: Parameters<typeof createRalphResumeOps>[0]): void {
    post(routes, 'resume', createRalphResumeOps(ctx).resumeSession);
}

export function registerRalphInputRoutes(routes: Route[], ctx: RalphInputRouteContext): void {
    const ops = createRalphInputOps(ctx);
    post(routes, 'input', ops.submitInput);
    post(routes, 'stop', (ws, id) => ops.stopSession(ws, id), false);
}

export function registerRalphSubmitRoutes(routes: Route[], ctx: Parameters<typeof createRalphSubmitOps>[0]): void {
    const ops = createRalphSubmitOps(ctx);
    post(routes, 'submit-pr', (ws, id) => ops.submitPr(ws, id), false);
}

export function registerRalphMaxIterationsRoutes(routes: Route[], ctx: Parameters<typeof createRalphMaxIterationsOps>[0]): void {
    post(routes, 'max-iterations', createRalphMaxIterationsOps(ctx).setMaxIterations);
}

// ---------------------------------------------------------------------------
// Ralph launch / start / approval / promote (AutomationService.CreateAutomation ralph now).
// ---------------------------------------------------------------------------

function postById(routes: Route[], pattern: RegExp, run: (id: string, body: any) => Promise<unknown>): void {
    routes.push({
        method: 'POST',
        pattern,
        handler: async (req, res, match) => {
            let body: unknown;
            try { body = await parseBody(req); } catch { return sendError(res, 400, 'Invalid JSON'); }
            try {
                sendJSON(res, 200, await run(match?.[1] ? decodeURIComponent(match[1]) : '', body ?? {}));
            } catch (error) {
                if (error instanceof RalphOpError) {return sendError(res, error.status, error.message);}
                throw error;
            }
        },
    });
}

export function registerRalphLaunchRoutes(routes: Route[], ctx: Parameters<typeof createRalphLaunchOps>[0]): void {
    const ops = createRalphLaunchOps(ctx);
    routes.push({ method: 'GET', pattern: /^\/api\/ralph-launch\/capabilities$/, handler: async (_req, res) => sendJSON(res, 200, ops.capabilities()) });
    postById(routes, /^\/api\/ralph-launch$/, (_id, body) => ops.launch(body));
}

export function registerRalphRoutes(routes: Route[], ctx: Parameters<typeof createRalphStartOps>[0]): void {
    postById(routes, /^\/api\/processes\/([^/]+)\/ralph-start$/, createRalphStartOps(ctx).startFromInterview);
}

export function registerRalphGrillingApprovalRoutes(routes: Route[], ctx: Parameters<typeof createRalphGrillingApprovalOps>[0]): void {
    postById(routes, /^\/api\/processes\/([^/]+)\/ralph-start\/approval$/, createRalphGrillingApprovalOps(ctx).approveStart);
}

export function registerRalphPromoteRoutes(routes: Route[], ctx: Parameters<typeof createRalphPromoteOps>[0]): void {
    postById(routes, /^\/api\/processes\/([^/]+)\/promote-to-ralph$/, createRalphPromoteOps(ctx).promote);
}
