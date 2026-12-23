/**
 * Ralph `resume` action (AutomationService.RunAutomation ralph action; was POST .../ralph-sessions/:sessionId/resume)
 *
 * Resumes a Ralph session that is stuck in `phase=executing` with no
 * in-flight task (i.e. the last iteration failed, was cancelled, or the
 * server crashed mid-loop). Re-enqueues the next iteration without
 * changing `maxIterations`.
 *
 * Contrast with `/continue` which extends a completed-at-cap session.
 */

import { RalphOpError } from '../ralph/ralph-op-error';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import { buildRalphIterationTask } from '@plusplusoneplusplus/coc-native';
import {
    findInFlightRalphTask,
    parseRalphAiSelection,
    recoverIterationPaths,
    resolveRalphContinuationAiSelection,
} from './ralph-route-utils';

export interface RalphResumeRouteContext {
    bridge: MultiRepoQueueRouter;
    store: ProcessStore;
    dataDir: string;
}

export function createRalphResumeOps(ctx: RalphResumeRouteContext) {
    const { bridge, store, dataDir } = ctx;

    const resumeSession = async (workspaceId: string, sessionId: string, body: any = {}): Promise<any> => {


            const aiSelection = parseRalphAiSelection(body);
            if ('error' in aiSelection) {
                throw new RalphOpError(400, aiSelection.error);
            }

            const journal = new RalphSessionStore({ dataDir });
            const record = await journal.readSessionRecord(workspaceId, sessionId);
            if (!record) {
                throw new RalphOpError(404, 'Ralph session not found');
            }

            if (record.phase !== 'executing') {
                throw new RalphOpError(409,
                    `Session phase is "${record.phase}"; resume is only for stuck executing sessions`,
                );
            }

            if (record.currentIteration >= record.maxIterations) {
                throw new RalphOpError(409,
                    'Session has reached its iteration cap; use /continue instead to extend the cap',
                );
            }

            const inFlight = findInFlightRalphTask(bridge, sessionId);
            if (inFlight) {
                throw new RalphOpError(409, `A Ralph task for this session is still ${inFlight.status}`);
            }

            const recovered = await recoverIterationPaths(record, store, workspaceId);
            const { workingDirectory, folderPath } = recovered;
            const { provider, model, reasoningEffort, effortTier, autoProviderRouting } =
                resolveRalphContinuationAiSelection(aiSelection.value, recovered);

            const nowIso = new Date().toISOString();
            try {
                await journal.appendResumeMarker(workspaceId, sessionId, record.currentIteration, nowIso);
            } catch (err) {
                getLogger().debug(
                    LogCategory.AI,
                    `[Ralph] appendResumeMarker failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
                );
            }

            const nextIteration = record.currentIteration + 1;
            const loopIndex = record.loops?.[record.loops.length - 1]?.loopIndex
                ?? record.iterations[record.iterations.length - 1]?.loopIndex
                ?? 1;
            const taskInput = buildRalphIterationTask({
                workspaceId,
                workingDirectory,
                folderPath,
                sessionId,
                originalGoal: record.originalGoal,
                iteration: nextIteration,
                maxIterations: record.maxIterations,
                dataDir,
                extraContext: { ralph: { loopIndex } },
                provider,
                model,
                reasoningEffort,
                effortTier,
                autoProviderRouting,
                humanInput: record.humanInputs?.find(input => input.iteration === record.currentIteration),
            });

            let taskId: string;
            try {
                if (record.completion) {
                    await journal.updateSessionRecord(workspaceId, sessionId, current => {
                        if (!current) throw new Error('Ralph session disappeared before resume');
                        const next = { ...current };
                        delete next.completion;
                        return next;
                    });
                }
                taskId = await bridge.enqueue(taskInput as any);
            } catch (err) {
                if (record.completion) {
                    await journal.recordCompletion(workspaceId, sessionId, record.completion);
                }
                getLogger().warn(
                    LogCategory.AI,
                    `[Ralph] resume enqueue failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
                );
                throw new RalphOpError(500, 'Failed to enqueue next iteration');
            }

            return ({
                resumed: true,
                sessionId,
                workspaceId,
                taskId,
                nextIteration,
                maxIterations: record.maxIterations,
            });
    };
    return { resumeSession };
}
