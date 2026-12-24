/**
 * Ralph `new-loop` action (AutomationService.RunAutomation ralph action; was POST .../ralph-sessions/:sessionId/new-loop)
 *
 * Starts a new goal-loop inside an existing Ralph session that reached
 * `RALPH_COMPLETE`. The session's `progress.md` (and therefore the full
 * iteration history) is inherited by the new loop — the agent resumes
 * with complete prior context at no extra cost.
 *
 * Contrast with `/continue`, which extends the budget for the *same* goal
 * when the session hit its iteration cap.
 */

import { RalphOpError } from '../ralph/ralph-op-error';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import { buildRalphIterationTask } from '@plusplusoneplusplus/coc-native';
import {
    findInFlightRalphTask,
    parseAdditionalIterations,
    recoverIterationPaths,
    resolveRalphContinuationAiSelection,
    resolveRalphAdditionalIterations,
    RALPH_RESUME_ADDITIONAL_LIMIT,
    RALPH_RESUME_HARD_CAP,
} from './ralph-route-utils';

export interface RalphNewLoopRouteContext {
    bridge: MultiRepoQueueRouter;
    store: ProcessStore;
    /** Repo-scoped data root (`~/.coc` or override). */
    dataDir: string;
}

export function createRalphNewLoopOps(ctx: RalphNewLoopRouteContext) {
    const { bridge, store, dataDir } = ctx;

    const startNewLoop = async (workspaceId: string, sessionId: string, body: any = {}): Promise<any> => {


            if (!body || typeof body.newGoal !== 'string' || body.newGoal.trim() === '') {
                throw new RalphOpError(400, 'Missing or empty field: newGoal');
            }
            const newGoal: string = body.newGoal;

            const additionalIterationsResult = parseAdditionalIterations(body, RALPH_RESUME_ADDITIONAL_LIMIT);
            if ('error' in additionalIterationsResult) {
                throw new RalphOpError(400, additionalIterationsResult.error);
            }
            const additionalIterations = additionalIterationsResult.value;

            const journal = new RalphSessionStore({ dataDir });
            const record = await journal.readSessionRecord(workspaceId, sessionId);
            if (!record) {
                throw new RalphOpError(404, 'Ralph session not found');
            }

            // Validate: only RALPH_COMPLETE sessions are eligible for a new loop.
            if (record.phase !== 'complete' || record.terminalReason !== 'RALPH_COMPLETE') {
                let detail: string;
                if (record.phase !== 'complete') {
                    detail = `Session phase is "${record.phase}"; new-loop requires RALPH_COMPLETE`;
                } else if (record.terminalReason === 'MANUAL_VERIFICATION_ONLY') {
                    detail = 'Session has manual verification pending; start a new session if more autonomous work is needed';
                } else {
                    detail = 'Session was not marked RALPH_COMPLETE; use /continue or start a new session';
                }
                throw new RalphOpError(409, detail);
            }

            // Defensive guard: refuse if a task with this sessionId is still queued/running.
            const inFlight = findInFlightRalphTask(bridge, sessionId);
            if (inFlight) {
                throw new RalphOpError(409, `A Ralph task for this session is still ${inFlight.status}`);
            }

            const resolvedAdd = resolveRalphAdditionalIterations(additionalIterations, dataDir, workspaceId);

            const prospectiveMax = record.maxIterations + resolvedAdd;
            if (prospectiveMax > RALPH_RESUME_HARD_CAP) {
                throw new RalphOpError(400,
                    `Resulting maxIterations (${prospectiveMax}) exceeds hard cap of ${RALPH_RESUME_HARD_CAP}`,
                );
            }

            // Atomically reset the session for the new loop. startNewLoop throws
            // with a .statusCode if ineligible (race guard — another caller may
            // have beaten us between our guard and this call).
            const nowIso = new Date().toISOString();
            let updated;
            try {
                updated = await journal.startNewLoop(workspaceId, sessionId, newGoal, resolvedAdd, nowIso);
            } catch (err: any) {
                const code: number = err?.statusCode ?? 500;
                const msg: string = err instanceof Error ? err.message : String(err);
                if (code === 404) {
                    throw new RalphOpError(404, msg);
                }
                if (code === 409) {
                    throw new RalphOpError(409, msg);
                }
                getLogger().warn(
                    LogCategory.AI,
                    `[Ralph] startNewLoop failed for ${sessionId}: ${msg}`,
                );
                throw new RalphOpError(500, 'Failed to start new loop');
            }

            // Determine the new loop index (last entry in loops[]).
            const loopIndex = updated.loops?.[updated.loops.length - 1]?.loopIndex ?? 2;
            const nextIteration = updated.currentIteration + 1;

            const recovered = await recoverIterationPaths(record, store, workspaceId);
            const { workingDirectory, folderPath } = recovered;
            const { provider, model, reasoningEffort, effortTier, autoProviderRouting } =
                resolveRalphContinuationAiSelection(undefined, recovered);

            const taskInput = buildRalphIterationTask({
                workspaceId,
                workingDirectory,
                folderPath,
                sessionId,
                originalGoal: newGoal,
                iteration: nextIteration,
                maxIterations: updated.maxIterations,
                dataDir,
                extraContext: { ralph: { loopIndex } },
                provider,
                model,
                reasoningEffort,
                effortTier,
                autoProviderRouting,
            });

            let taskId: string;
            try {
                taskId = await bridge.enqueue(taskInput as any);
            } catch (err) {
                getLogger().warn(
                    LogCategory.AI,
                    `[Ralph] new-loop enqueue failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
                );
                throw new RalphOpError(500, 'Failed to enqueue next iteration');
            }

            return ({
                resumed: true,
                sessionId,
                workspaceId,
                loopIndex,
                taskId,
                nextIteration,
                newMaxIterations: updated.maxIterations,
            });
    };
    return { startNewLoop };
}
