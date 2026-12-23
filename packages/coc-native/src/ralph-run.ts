/**
 * What follows a finished Ralph task, run natively (`rust/core/src/ralph/run.rs`
 * and `tasks.rs`): record the outcome in the session's files, decide, and
 * queue the next iteration, a final check, a format repair or a gap-fix loop,
 * or end the session. Was coc `server/ralph/orchestrate-*.ts`, `enqueue-*.ts`
 * and `record-iteration.ts`.
 *
 * A run hands its steps back in order to a {@link RalphRunHost}: the queue,
 * the live events, the process store and the log stay with the caller.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { ReasoningEffort } from './generated-model-types';
import type { RalphHumanInput, RalphSessionCompleteReason, RalphSessionRecord, RalphSubmitRecord } from './ralph';
import { decode, encode, jsonParseError, notifySessionChanged, rethrowStoreError } from './ralph-internals';

const FUNCTIONS = [
    'ralphRunStart',
    'ralphBuildIterationTask',
    'ralphBuildSubmitTask',
    'ralphPlanSubmit',
] as const;

/** The slice of the addon this capability needs. */
export type NativeRalphRunAddon = { [K in (typeof FUNCTIONS)[number]]: (typeof Bindings)[K] };

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeRalphRun(): NativeRalphRunAddon {
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && FUNCTIONS.every(name => typeof addon[name] === 'function')) {
        return addon as unknown as NativeRalphRunAddon;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Ralph run capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** A Ralph session ended. */
export interface RalphSessionCompleteEvent {
    workspaceId: string;
    sessionId?: string;
    processId: string;
    totalIterations: number;
    reason: RalphSessionCompleteReason;
}

/** A Ralph session waits for the user's answers. */
export interface RalphAwaitingInputEvent {
    workspaceId: string;
    sessionId: string;
    processId: string;
    iteration: number;
}

/** The caller's side of a run. */
export interface RalphRunHost {
    log(level: 'debug' | 'info' | 'warn', message: string): void;
    /** Queue a task and return its id. A refusal ends the session. */
    enqueueTask(task: object): string;
    /** An error thrown here ends the run and is rethrown to the caller. */
    broadcastSessionComplete(event: RalphSessionCompleteEvent): void;
    broadcastAwaitingInput?(event: RalphAwaitingInputEvent): void;
    /** Mark the asking iteration's process as waiting for the user. */
    markAwaitingInput?(processId: string): Promise<unknown>;
    /** Ask the checker, in its own chat, once more for its result; false when it cannot be asked. */
    requestRepairTurn?(prompt: string): boolean;
    /** The checked out commit of `cwd`, if it can be read. */
    headSha?(cwd: string): Promise<string | undefined>;
}

/** What the tasks a run queues take from the finished one. */
interface RalphFollowOnFields {
    /** The CoC data dir. Without it nothing is saved. */
    dataDir?: string;
    workingDirectory?: string;
    folderPath?: string;
    provider?: string;
    repoId?: string;
    existingTaskConfig?: Record<string, unknown>;
}

export interface RalphIterationRun extends RalphFollowOnFields {
    responseText: string;
    completedTaskId: string;
    processId: string;
    workspaceId?: string;
    sessionId?: string;
    originalGoal?: string;
    currentIteration?: number;
    /** The cap the task was queued with; the one in `session.json` wins. */
    maxIterations?: number;
    /** When the iteration began, in epoch ms. */
    iterationStartMs?: number;
    /** `context.ralph` of the finished task. */
    ralphCtx?: object;
    /** The finished task's whole context, carried into the next one. */
    existingPayloadContext?: object;
}

export interface RalphFinalCheckRun extends RalphFollowOnFields {
    dataDir: string;
    workspaceId: string;
    sessionId: string;
    checkIndex: number;
    loopIndex: number;
    sourceIteration: number;
    taskId: string;
    processId: string;
    responseText: string;
    /** How many gap-fix loops one session may start. */
    maxGapFixLoops: number;
    /** The iterations a gap-fix loop adds to the cap. */
    additionalIterations: number;
    /** Context carried into a gap-fix loop. */
    extraContext?: object;
}

export interface RalphSubmitRun {
    dataDir: string;
    workspaceId: string;
    sessionId: string;
    /** 1-based index of the submit within the session. */
    submitIndex: number;
    taskId: string;
    processId: string;
    responseText: string;
}

/** Record a finished iteration, then continue, check, ask or end. */
export function runRalphIteration(input: RalphIterationRun, host: RalphRunHost): Promise<void> {
    return run({ kind: 'iteration', ...input }, host);
}

/** Record a final check, then end the session, ask for a repair, or start a gap-fix loop. */
export function runRalphFinalCheck(input: RalphFinalCheckRun, host: RalphRunHost): Promise<void> {
    return run({ kind: 'finalCheck', ...input }, host);
}

/** Record a PR submit's result. Failed writes are logged; no more work is queued. */
export function runRalphSubmit(input: RalphSubmitRun, host: Pick<RalphRunHost, 'log'>): Promise<void> {
    return run({ kind: 'submit', ...input }, host as RalphRunHost);
}

async function run(job: { kind: string; dataDir?: string }, host: RalphRunHost): Promise<void> {
    const native = await loadNativeRalphRun().ralphRunStart(encode(job), new Date().toISOString());
    let thrown: unknown;
    for (;;) {
        const step = await native.next();
        const value = step.value ? decode<never>(step.value) : undefined;
        switch (step.kind) {
            case 'done':
                if (step.error) rethrowStoreError(new Error(step.error));
                if (step.failed) throw thrown;
                return;
            case 'debug':
            case 'info':
            case 'warn':
                host.log(step.kind, value!);
                break;
            case 'changed':
                notifySessionChanged(job.dataDir!, value!);
                break;
            default:
                try {
                    const answer = await ask(host, step.kind, value!);
                    native.answer({ value: answer === undefined ? undefined : JSON.stringify(answer) });
                } catch (err) {
                    thrown = err;
                    native.answer({ error: err instanceof Error ? err.message : String(err) });
                }
        }
    }
}

function ask(host: RalphRunHost, kind: string, value: never): unknown {
    switch (kind) {
        case 'enqueue': return host.enqueueTask(value);
        case 'complete': return void host.broadcastSessionComplete(value);
        case 'awaitingInput': return void host.broadcastAwaitingInput?.(value);
        case 'markAwaitingInput': return host.markAwaitingInput?.(value);
        case 'repair': return host.requestRepairTurn?.(value);
        case 'headSha': return host.headSha?.(value);
        case 'jsonError': return jsonParseError(value);
        default: throw new Error(`Unknown Ralph run step: ${kind}`);
    }
}

export interface BuildRalphIterationTaskInput<TProvider extends string = string> {
    workspaceId?: string;
    workingDirectory?: string;
    folderPath?: string;
    sessionId: string;
    originalGoal: string;
    iteration: number;
    maxIterations: number;
    /** The CoC data dir; with it the prompt names the progress journal. */
    dataDir?: string;
    /** Context to carry over. Its `ralph` fields never replace the loop's own. */
    extraContext?: object;
    /** Defaults to "Ralph iteration N (sessionId)". */
    displayName?: string;
    provider?: TProvider;
    model?: string;
    reasoningEffort?: ReasoningEffort;
    /** Expanded to a model and effort once the provider is known. */
    effortTier?: string;
    /** Let Auto pick the provider when the task is queued. */
    autoProviderRouting?: boolean;
    /** The session this task continues, which lets it run ahead of unrelated exclusive work. */
    continuationOfSessionId?: string;
    /** The user's answers to the questions of the iteration before. */
    humanInput?: RalphHumanInput;
}

/** A queue task of a Ralph loop. */
export interface RalphTask<TProvider extends string = string> {
    type: 'chat';
    priority: 'normal' | 'low' | 'high';
    repoId?: string;
    folderPath?: string;
    continuationOfSessionId?: string;
    displayName: string;
    config: { model?: string; reasoningEffort?: ReasoningEffort; effortTier?: string };
    payload: {
        kind: 'chat';
        mode: 'ralph';
        prompt: string;
        workspaceId?: string;
        workingDirectory?: string;
        folderPath?: string;
        provider?: TProvider;
        context: Record<string, unknown> & { ralph: Record<string, unknown> & { sessionId: string; originalGoal: string } };
    };
}

/** The task that runs one iteration. */
export function buildRalphIterationTask<TProvider extends string = string>(
    input: BuildRalphIterationTaskInput<TProvider>,
): RalphTask<TProvider> {
    return decode(loadNativeRalphRun().ralphBuildIterationTask(encode(input)));
}

/** What a session's next PR submit looks like. */
export interface RalphSubmitPlan {
    /** A submit still queued or running; it blocks another one. */
    activeSubmit?: RalphSubmitRecord;
    submitIndex: number;
    /** HEAD after the last completed iteration; closes the commit range. */
    endSha?: string;
    /** Commits earlier submits already sent. */
    excludeShas: string[];
}

export function planRalphSubmit(record: RalphSessionRecord): RalphSubmitPlan {
    return decode(loadNativeRalphRun().ralphPlanSubmit(encode(record)));
}

export interface BuildRalphSubmitTaskInput {
    workspaceId: string;
    sessionId: string;
    originalGoal: string;
    submitIndex: number;
    progressPath: string;
    /** HEAD when the session was created; absent on old sessions. */
    baselineSha?: string;
    endSha?: string;
    excludeShas?: string[];
    sessionStartedAt: string;
    sessionCompletedAt?: string;
    workingDirectory?: string;
    folderPath?: string;
}

/** The task that publishes a session's commits as a pull request, on the workspace's default model. */
export function buildRalphSubmitTask(input: BuildRalphSubmitTaskInput): RalphTask {
    return decode(loadNativeRalphRun().ralphBuildSubmitTask(encode(input)));
}
