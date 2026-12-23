/**
 * CoC's side of what follows a finished Ralph task. coc-native records the
 * outcome, decides, and builds the next task (`runRalphIteration`,
 * `runRalphFinalCheck`, `runRalphSubmit`); the queue, live events, process
 * store and log are supplied here.
 */

import {
    runRalphFinalCheck,
    runRalphIteration,
    runRalphSubmit,
    type RalphFinalCheckRun,
    type RalphIterationRun,
    type RalphRunHost,
    type RalphSubmitRun,
} from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { resolveRalphAdditionalIterations } from '../routes/ralph-route-utils';
import { gitHeadSha } from './capture-baseline-sha';
import { setRalphProcessPhase } from './process-phase';

type HostDeps = Omit<RalphRunHost, 'log' | 'headSha' | 'markAwaitingInput'>;

/** What the follow-on tasks take from the finished one. */
type FollowOnDeps = Pick<
    RalphIterationRun,
    'dataDir' | 'workingDirectory' | 'folderPath' | 'provider' | 'repoId' | 'existingTaskConfig'
>;

const log: RalphRunHost['log'] = (level, message) => getLogger()[level](LogCategory.AI, message);

export interface OrchestrateRalphIterationDeps
    extends Omit<HostDeps, 'requestRepairTurn'>, FollowOnDeps, Pick<RalphIterationRun, 'existingPayloadContext'> {
    /** Marks the asking iteration's process as waiting for the user (chat-list marker). */
    processStore?: ProcessStore;
}

export type OrchestrateRalphIterationInput =
    Omit<RalphIterationRun, keyof FollowOnDeps | 'existingPayloadContext'> & { deps: OrchestrateRalphIterationDeps };

/** Rejects when the terminal outcome could not be saved or published. */
export function orchestrateRalphIteration({ deps, ...input }: OrchestrateRalphIterationInput): Promise<void> {
    const { enqueueTask, broadcastSessionComplete, broadcastAwaitingInput, processStore, ...followOn } = deps;
    return runRalphIteration({ ...input, ...followOn }, {
        log,
        enqueueTask,
        broadcastSessionComplete,
        broadcastAwaitingInput,
        markAwaitingInput: processId => setRalphProcessPhase(processStore, processId, 'awaiting-input'),
        headSha: gitHeadSha,
    });
}

export interface OrchestrateFinalCheckDeps
    extends Omit<HostDeps, 'broadcastAwaitingInput'>, FollowOnDeps, Pick<RalphFinalCheckRun, 'maxGapFixLoops' | 'extraContext'> {
    dataDir: string;
}

export type OrchestrateFinalCheckInput =
    Omit<RalphFinalCheckRun, keyof FollowOnDeps | 'maxGapFixLoops' | 'additionalIterations' | 'extraContext'>
    & { deps: OrchestrateFinalCheckDeps };

/** Rejects when the terminal outcome could not be saved or published. */
export function orchestrateFinalCheck({ deps, ...input }: OrchestrateFinalCheckInput): Promise<void> {
    const { enqueueTask, broadcastSessionComplete, requestRepairTurn, ...run } = deps;
    const additionalIterations = resolveRalphAdditionalIterations(undefined, deps.dataDir, input.workspaceId);
    return runRalphFinalCheck(
        { ...input, ...run, additionalIterations },
        { log, enqueueTask, broadcastSessionComplete, requestRepairTurn },
    );
}

/** Failed writes are logged; a submit never queues more work. */
export function orchestrateSubmitCompletion(input: RalphSubmitRun): Promise<void> {
    return runRalphSubmit(input, { log });
}
