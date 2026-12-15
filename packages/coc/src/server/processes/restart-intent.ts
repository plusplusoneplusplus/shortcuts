/**
 * Restart intent: which runs a deliberate shutdown is about to cut off.
 *
 * A restart (ServerService.RestartServer, or SIGTERM/SIGINT from an update or
 * supervisor) can stop a provider child before this server exits. Children in
 * the same process group get the same SIGTERM, so a Claude turn can fail with
 * "exited with code 143" while the server is still closing, and the executor
 * records that as an ordinary provider failure. The startup sweep only looks at
 * chats still marked `running`, so those chats stayed failed with no resume.
 *
 * At the start of shutdown this writes `<dataDir>/restart-intent.json`
 * synchronously, before anything is killed: the time, each running queue run
 * (process id, task id, workspace, provider), and each chat with a live
 * provider turn (a chat continued after Stop has a live turn but no running
 * queue task). At startup the chats the orphan sweep failed are saved into the
 * same file first, then {@link classifyRestartIntent} looks at each listed run:
 *
 * - failed during the shutdown → interrupted by the restart; its error is
 *   rewritten and it joins the restart-resume candidates,
 * - still `running` → the orphan sweep already failed it (also a candidate),
 * - cancelled (user), completed, queued (a follow-up will run), failed before
 *   the shutdown (a real failure), deleted, archived, moved to another
 *   workspace, or whose sandbox is gone → left alone.
 *
 * The file is removed only after the resumes are scheduled, so a crash during
 * startup reads it again; scheduling is idempotent per chat (see
 * `RestartResumeService`), so nothing runs twice.
 */

import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { AIProcess, ProcessStore, QueuedTask } from '@plusplusoneplusplus/forge';
import { taskProcessId } from './running-work';

export const RESTART_INTENT_FILE = 'restart-intent.json';
/** Error recorded on a run the restart cut off. */
export const RESTART_INTERRUPTED_ERROR = 'Interrupted by server restart';
/**
 * The update that drops a stale {@link RESTART_INTERRUPTED_ERROR} once a later
 * turn of the chat completes: the chat is no longer interrupted, so the old
 * error must not stay on a completed row. Other errors are left alone. `null`
 * (not `undefined`) so the store writes the column instead of skipping it.
 */
export function clearStaleRestartError(error: string | null | undefined): Pick<AIProcess, 'error'> | Record<string, never> {
    return typeof error === 'string' && error.startsWith(RESTART_INTERRUPTED_ERROR)
        ? { error: null as unknown as string }
        : {};
}
/**
 * A run that failed this long before the intent was written still counts: a
 * provider child can see the group SIGTERM a moment before this server does.
 */
export const RESTART_INTENT_EARLY_MS = 5_000;
/**
 * Failures this soon after the intent are the shutdown's own kills, whatever
 * the provider said. Later failures (a long drain) count only with a
 * termination error, so a real provider failure is not resumed.
 */
export const RESTART_INTENT_KILL_WINDOW_MS = 15_000;
/** Errors that mean the provider process was stopped, not that it failed. */
const TERMINATION_ERROR = /\b(exit(?:ed)?(?: with)? code (?:130|137|143)|SIG(?:TERM|INT|KILL|HUP)|killed|orphaned by server restart|server (?:is )?(?:shutting down|restart))/i;

export type RestartIntentReason = 'restart' | 'shutdown';

export interface RestartIntentRun {
    processId: string;
    taskId: string;
    workspaceId?: string;
    provider?: string;
    /** When this run was found running (ISO); runs kept from an earlier intent keep theirs. */
    interruptedAt: string;
}

export interface RestartIntent {
    version: 1;
    id: string;
    reason: RestartIntentReason;
    requestedAt: string;
    pid: number;
    runs: RestartIntentRun[];
}

export type RestartIntentSkip =
    | 'deleted' | 'archived' | 'workspace-moved' | 'workspace-removed'
    | 'cancelled' | 'completed' | 'queued' | 'provider-failure' | 'not-interrupted';

export interface RestartIntentClassification {
    /** Chats to hand to restart resume, in intent order. */
    interrupted: string[];
    skipped: Array<{ processId: string; reason: RestartIntentSkip }>;
}

function intentPath(dataDir: string): string {
    return path.join(dataDir, RESTART_INTENT_FILE);
}

function str(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value : undefined;
}

/** A chat with a provider turn running now (see `MultiRepoQueueRouter.getLiveTurns`). */
export interface RestartIntentLiveTurn {
    processId: string;
    provider?: string;
}

/**
 * The runs a shutdown would cut off: running queue tasks, tasks that failed in
 * the last {@link RESTART_INTENT_EARLY_MS} (the signal can reach the provider
 * child first), and every chat with a live provider turn. The last covers a
 * chat whose queue task is not running, such as one continued after Stop: the
 * Stop moved its task to history while the next turn ran. Tasks being
 * cancelled are left out here; a live turn the user stopped is listed, and
 * startup skips it by its `cancelled` status. One entry per chat.
 */
export function collectRestartIntentRuns(
    running: readonly QueuedTask[],
    recentHistory: readonly QueuedTask[] = [],
    now: number = Date.now(),
    liveTurns: readonly RestartIntentLiveTurn[] = [],
): RestartIntentRun[] {
    const at = new Date(now).toISOString();
    const runs = new Map<string, RestartIntentRun>();
    const add = (task: QueuedTask) => {
        const processId = taskProcessId(task);
        if (runs.has(processId)) {return;}
        const payload = (task.payload ?? {}) as Record<string, unknown>;
        const workspaceId = str(payload.workspaceId) ?? str(task.repoId);
        const provider = str(payload.provider) ?? str((task as { provider?: unknown }).provider);
        runs.set(processId, {
            processId, taskId: task.id, interruptedAt: at,
            ...(workspaceId ? { workspaceId } : {}),
            ...(provider ? { provider } : {}),
        });
    };
    for (const task of running) {
        if (task.status === 'running') {add(task);}
    }
    for (const task of recentHistory) {
        if (task.status === 'failed' && typeof task.completedAt === 'number' && now - task.completedAt <= RESTART_INTENT_EARLY_MS) {add(task);}
    }
    for (const turn of liveTurns) {
        const processId = str(turn.processId);
        if (!processId || runs.has(processId)) {continue;}
        const provider = str(turn.provider);
        runs.set(processId, { processId, taskId: processId, interruptedAt: at, ...(provider ? { provider } : {}) });
    }
    return [...runs.values()];
}

/** The unconsumed intent, if a valid one is on disk. */
export function readRestartIntent(dataDir: string): RestartIntent | undefined {
    try {
        const raw = JSON.parse(fs.readFileSync(intentPath(dataDir), 'utf8')) as Partial<RestartIntent>;
        if (raw?.version !== 1 || typeof raw.requestedAt !== 'string' || !Array.isArray(raw.runs)) {return undefined;}
        const runs = raw.runs.filter((run): run is RestartIntentRun =>
            !!run && typeof run.processId === 'string' && typeof run.taskId === 'string' && typeof run.interruptedAt === 'string');
        return { version: 1, id: str(raw.id) ?? randomUUID(), reason: raw.reason === 'restart' ? 'restart' : 'shutdown', requestedAt: raw.requestedAt, pid: Number(raw.pid) || 0, runs };
    } catch {
        return undefined;
    }
}

/**
 * Record the intent. Synchronous on purpose: it runs from a signal handler or
 * just before `process.exit`, before any provider child is stopped. An intent
 * the last startup never consumed is merged, so a restart during recovery
 * keeps the older runs. Never throws.
 */
export function writeRestartIntent(
    dataDir: string,
    reason: RestartIntentReason,
    runs: readonly RestartIntentRun[],
    now: number = Date.now(),
): RestartIntent | undefined {
    try {
        const previous = readRestartIntent(dataDir);
        const merged = new Map<string, RestartIntentRun>();
        for (const run of previous?.runs ?? []) {merged.set(run.processId, run);}
        for (const run of runs) {if (!merged.has(run.processId)) {merged.set(run.processId, run);}}
        const requestedAt = new Date(now).toISOString();
        const intent: RestartIntent = {
            version: 1,
            id: randomUUID(),
            // A requested restart stays a restart if a signal follows it.
            reason: previous?.reason === 'restart' && previous.pid === process.pid ? 'restart' : reason,
            // The earliest shutdown time of this process: failures after it are shutdown failures.
            requestedAt: previous && previous.pid === process.pid ? previous.requestedAt : requestedAt,
            pid: process.pid,
            runs: [...merged.values()],
        };
        fs.mkdirSync(dataDir, { recursive: true });
        const file = intentPath(dataDir);
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(intent));
        fs.renameSync(tmp, file);
        return intent;
    } catch {
        return undefined;
    }
}

/**
 * Record the runs `queue` is running now, plus every chat in `liveTurns`.
 * Synchronous and never throws.
 */
export function recordRestartIntent(
    dataDir: string,
    queue: { getRunning(): QueuedTask[]; getHistory(): QueuedTask[] } | undefined,
    reason: RestartIntentReason,
    now: number = Date.now(),
    liveTurns?: () => readonly RestartIntentLiveTurn[],
): RestartIntent | undefined {
    let running: QueuedTask[] = [];
    let history: QueuedTask[] = [];
    let live: readonly RestartIntentLiveTurn[] = [];
    // Each source on its own: one failing must not drop the others.
    try { if (queue) {running = queue.getRunning();} } catch { /* other sources still count */ }
    try { if (queue) {history = queue.getHistory();} } catch { /* other sources still count */ }
    try { live = liveTurns?.() ?? []; } catch { /* other sources still count */ }
    // Record the time even with no runs: failures after it still classify by time.
    return writeRestartIntent(dataDir, reason, collectRestartIntentRuns(running, history, now, live), now);
}

/**
 * Save the chats this startup's sweep failed into the intent before any resume
 * is scheduled, so a crash or restart during recovery finds them on the next
 * startup instead of leaving them failed. Runs already listed keep their entry.
 * Returns the intent now on disk (undefined only when the write failed).
 */
export function recordStartupRecovery(
    dataDir: string,
    sweptProcessIds: readonly string[],
    now: number = Date.now(),
): RestartIntent | undefined {
    const at = new Date(now).toISOString();
    const previous = readRestartIntent(dataDir);
    const listed = new Set(previous?.runs.map(run => run.processId));
    const added = [...new Set(sweptProcessIds)].filter(id => !listed.has(id));
    if (added.length === 0) {return previous;}
    return writeRestartIntent(dataDir, previous?.reason ?? 'shutdown',
        added.map(processId => ({ processId, taskId: processId, interruptedAt: at })), now);
}

/** Chats to resume, each once, in order: the sweep's first, then the intent's. */
export function mergeRestartCandidates(...lists: ReadonlyArray<readonly string[]>): string[] {
    return [...new Set(lists.flat())];
}

/** Remove the intent once its resumes are scheduled. Only the intent read at startup is removed. */
export function clearRestartIntent(dataDir: string, intentId: string): void {
    try {
        if (readRestartIntent(dataDir)?.id !== intentId) {return;}
        fs.unlinkSync(intentPath(dataDir));
    } catch {
        // Already gone.
    }
}

function toMs(value: Date | string | undefined | null): number | undefined {
    if (!value) {return undefined;}
    const ms = value instanceof Date ? value.getTime() : Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
}

/** Whether a failed run ended because the shutdown stopped it. */
export function failedByShutdown(process: Pick<AIProcess, 'endTime' | 'error'>, run: Pick<RestartIntentRun, 'interruptedAt'>, requestedAt: string): boolean {
    const ended = toMs(process.endTime as Date | string | undefined);
    const shutdownAt = Math.min(toMs(requestedAt) ?? Infinity, toMs(run.interruptedAt) ?? Infinity);
    if (ended === undefined || !Number.isFinite(shutdownAt)) {return false;}
    if (ended < shutdownAt - RESTART_INTENT_EARLY_MS) {return false;}
    if (ended <= shutdownAt + RESTART_INTENT_KILL_WINDOW_MS) {return true;}
    return TERMINATION_ERROR.test(process.error ?? '');
}

export interface ClassifyRestartIntentDeps {
    store: Pick<ProcessStore, 'getProcess' | 'updateProcess'>;
    /** False when the run's workspace is gone (a removed sandbox). */
    workspaceExists: (workspaceId: string) => boolean | Promise<boolean>;
}

/**
 * Sort the intent's runs into restart-interrupted chats and the rest. Call
 * after the orphan sweep. Failed-by-shutdown chats get
 * {@link RESTART_INTERRUPTED_ERROR}. Idempotent.
 */
export async function classifyRestartIntent(intent: RestartIntent, deps: ClassifyRestartIntentDeps): Promise<RestartIntentClassification> {
    const interrupted: string[] = [];
    const skipped: RestartIntentClassification['skipped'] = [];
    for (const run of intent.runs) {
        const skip = (reason: RestartIntentSkip) => { skipped.push({ processId: run.processId, reason }); };
        let proc: AIProcess | undefined;
        try {
            proc = await deps.store.getProcess(run.processId);
        } catch {
            proc = undefined;
        }
        if (!proc) { skip('deleted'); continue; }
        if (proc.archived) { skip('archived'); continue; }
        const workspaceId = str(proc.metadata?.workspaceId);
        if (run.workspaceId && workspaceId && run.workspaceId !== workspaceId) { skip('workspace-moved'); continue; }
        const owner = workspaceId ?? run.workspaceId;
        if (owner && !(await deps.workspaceExists(owner))) { skip('workspace-removed'); continue; }
        switch (proc.status) {
            case 'running':
                // The sweep has not run, or could not fail it: leave it to the sweep.
                skip('not-interrupted');
                continue;
            case 'cancelling':
            case 'cancelled':
                skip('cancelled');
                continue;
            case 'completed':
                skip('completed');
                continue;
            case 'queued':
                skip('queued');
                continue;
            case 'failed':
                break;
            default:
                skip('not-interrupted');
                continue;
        }
        // Failed before the shutdown, or long after it with a real error.
        if (!failedByShutdown(proc, run, intent.requestedAt)) { skip('provider-failure'); continue; }
        if (!(proc.error ?? '').startsWith(RESTART_INTERRUPTED_ERROR)) {
            const cause = proc.error && proc.error !== 'Process orphaned by server restart' ? ` (${proc.error})` : '';
            await deps.store.updateProcess(proc.id, { error: `${RESTART_INTERRUPTED_ERROR}${cause}` }).catch(() => undefined);
        }
        interrupted.push(proc.id);
    }
    return { interrupted, skipped };
}
