/**
 * Bridge → journal write helper for one completed Ralph iteration.
 *
 * Wraps the `RalphSessionStore` calls used by `CLITaskExecutor`'s
 * `enqueueRalphNextIteration` so the sequence (append section, capture HEAD,
 * then the native `recordIterationOutcome` update of session.json) is
 * unit-testable in isolation.
 *
 * No-ops when the dataDir, workspaceId, or sessionId is missing — supports
 * legacy in-flight sessions gracefully.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import { gitHeadSha } from './capture-baseline-sha';
import type {
    RalphExitSignal,
    RalphSessionRecord,
    RalphTerminalReason,
} from './types';

export interface RecordIterationInput {
    dataDir?: string;
    workspaceId?: string;
    sessionId?: string;
    iteration: number;
    maxIterations: number;
    signal: RalphExitSignal;
    progressBody: string;
    taskId: string;
    processId: string;
    /** True when the loop will continue with another iteration. */
    shouldContinue: boolean;
    /** Optional explicit terminal reason from the portable decision layer. */
    terminalReason?: RalphTerminalReason;
    /** Goal text used to seed `session.json` if it does not yet exist. */
    originalGoal?: string;
    /** Override clock for tests. Defaults to `new Date().toISOString()`. */
    nowIso?: string;
    /**
     * Epoch-ms timestamp of when this iteration began executing. When
     * provided, the safety-net section append is skipped if the journal's
     * mtime advanced past it (i.e. the AI wrote its own section). When
     * omitted, the safety-net section is always written.
     */
    iterationStartMs?: number;
    /**
     * Fallback execution directory for the post-iteration HEAD capture, used
     * when the session record carries no worktree.
     */
    workingDirectory?: string;
    /**
     * Last-resort source for the workspace checkout root, mirroring
     * `captureRalphBaselineSha`'s fallback.
     */
    processStore?: ProcessStore;
}

export interface RecordIterationResult {
    skipped: boolean;
    /** True when the safety-net append was skipped because the AI already wrote a section. */
    aiWroteSection?: boolean;
    record?: RalphSessionRecord;
}

export async function recordRalphIteration(
    input: RecordIterationInput,
    storeOverride?: RalphSessionStore,
): Promise<RecordIterationResult> {
    const { dataDir, workspaceId, sessionId } = input;
    if ((!dataDir && !storeOverride) || !workspaceId || !sessionId) {
        return { skipped: true };
    }

    const store = storeOverride ?? new RalphSessionStore({ dataDir: dataDir! });
    const now = input.nowIso ?? new Date().toISOString();

    // Safety-net: only append if the AI did not already write a section
    // for this iteration (detected via progress.md mtime).
    let aiWroteSection = false;
    if (typeof input.iterationStartMs === 'number') {
        aiWroteSection = await store.progressMtimeAfter(workspaceId, sessionId, input.iterationStartMs);
    }

    if (!aiWroteSection) {
        await store.appendProgressSection(workspaceId, sessionId, {
            iteration: input.iteration,
            signal: input.signal,
            timestamp: now,
            body: input.progressBody || '(no RALPH_PROGRESS body provided)',
        });
    }

    // Best-effort HEAD capture so PR submit can close the commit range at the
    // session's last completed iteration instead of an open-ended `..HEAD`.
    // Any failure leaves the field absent; a broken native addon propagates.
    const headSha = await captureIterationHeadSha(store, input, workspaceId, sessionId);

    // Phase, terminal reason and the iterations[] entry are decided by the
    // native store (a RALPH_NEEDS_INPUT iteration pauses the session; the
    // question itself is persisted by the orchestrator's `awaitInput` action).
    const record = await store.recordIterationOutcome(workspaceId, sessionId, {
        iteration: input.iteration,
        maxIterations: input.maxIterations,
        signal: input.signal,
        taskId: input.taskId,
        processId: input.processId,
        shouldContinue: input.shouldContinue,
        terminalReason: input.terminalReason,
        originalGoal: input.originalGoal,
        nowIso: now,
        ...(headSha ? { headSha } : {}),
    });

    return { skipped: false, aiWroteSection, record };
}

/**
 * Resolve the directory this iteration ran in and read its HEAD SHA.
 *
 * A worktree-backed session MUST be read in the worktree checkout — the
 * workspace root's HEAD says nothing about the session's commits. Falls back
 * to the caller-supplied working directory, then to the workspace's registered
 * root, the same way `captureRalphBaselineSha` does.
 */
async function captureIterationHeadSha(
    store: RalphSessionStore,
    input: RecordIterationInput,
    workspaceId: string,
    sessionId: string,
): Promise<string | undefined> {
    let cwd: string | undefined;
    try {
        cwd = (await store.readSessionRecord(workspaceId, sessionId))?.worktree?.path;
    } catch {
        cwd = undefined;
    }
    cwd = cwd ?? input.workingDirectory;
    if (!cwd && input.processStore) {
        try {
            const workspaces = await input.processStore.getWorkspaces();
            cwd = workspaces.find(w => w.id === workspaceId)?.rootPath;
        } catch {
            cwd = undefined;
        }
    }
    if (!cwd) return undefined;
    return gitHeadSha(cwd);
}
