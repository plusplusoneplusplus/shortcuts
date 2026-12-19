/**
 * Queue row <-> message converters: the queue task rows the task store
 * writes, and the queue ops' stats, to and from the queue.proto messages.
 * Used by ChatService's queue RPCs, `coc queue` and the queue test helpers.
 */
import { create, type JsonObject } from '@bufbuild/protobuf';
import { timestampDate, timestampFromMs, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    PauseMarkerSchema, QueueItemSchema, QueueStatsSchema, QueueTaskSchema, RepoGateSchema, RepoQueueSchema, scopeName, scopeOf,
    type PauseMarker, type QueueItem, type QueueStats, type QueueTask, type RepoQueue,
} from '@plusplusoneplusplus/coc-api';

type Row = Record<string, unknown>;

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const tsOf = (ms: unknown): Timestamp | undefined => (num(ms) !== undefined ? timestampFromMs(ms as number) : undefined);
const msOf = (t: Timestamp | undefined) => (t ? timestampDate(t).getTime() : undefined);
const jsonClean = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value ?? {})) as JsonObject;

/** A task store row (list, history or the task itself) as a QueueTask. */
export function queueTaskFromRow(row: Row, position = -1): QueueTask {
    return create(QueueTaskSchema, {
        id: str(row.id),
        chatId: str(row.processId),
        repoId: str(row.repoId),
        type: str(row.type),
        priority: str(row.priority),
        status: str(row.status),
        createdAt: tsOf(row.createdAt),
        displayName: str(row.displayName),
        frozen: row.frozen === true,
        frozenUntil: tsOf(row.frozenUntil),
        admitted: row.admitted === true,
        position,
        details: jsonClean(row),
    });
}

/** The task store row a QueueTask came from. */
export function queueTaskRow(task: QueueTask): Row {
    const details = (task.details ?? {}) as Row;
    return { ...details, id: task.id };
}

function pauseMarkerFromRow(row: Row): PauseMarker {
    return create(PauseMarkerSchema, {
        id: str(row.id),
        createdAt: tsOf(row.createdAt),
        durationHours: num(row.durationHours) ?? 0,
        scope: scopeOf(row.scope),
        afterIndex: -1,
    });
}

function pauseMarkerRow(marker: PauseMarker): Row {
    const scope = scopeName(marker.scope);
    return {
        kind: 'pause-marker',
        id: marker.id,
        createdAt: msOf(marker.createdAt) ?? 0,
        ...(marker.durationHours ? { durationHours: marker.durationHours } : {}),
        ...(scope ? { scope } : {}),
    };
}

export function queueItemFromRow(row: Row, position: number): QueueItem {
    return row.kind === 'pause-marker'
        ? create(QueueItemSchema, { kind: { case: 'pauseMarker', value: pauseMarkerFromRow(row) } })
        : create(QueueItemSchema, { kind: { case: 'task', value: queueTaskFromRow(row, position) } });
}

export function queueItemRow(item: QueueItem): Row | undefined {
    if (item.kind.case === 'task') {return queueTaskRow(item.kind.value);}
    if (item.kind.case === 'pauseMarker') {return pauseMarkerRow(item.kind.value);}
    return undefined;
}

/** The queue ops' stats object as QueueStats. */
export function queueStatsFromRest(stats: Row | undefined): QueueStats {
    const s = stats ?? {};
    const gate = s.repoGate as Row | undefined;
    return create(QueueStatsSchema, {
        queued: num(s.queued) ?? 0,
        running: num(s.running) ?? 0,
        completed: num(s.completed) ?? 0,
        failed: num(s.failed) ?? 0,
        cancelled: num(s.cancelled) ?? 0,
        total: num(s.total) ?? 0,
        paused: s.isPaused === true,
        pausedUntil: tsOf(s.pausedUntil),
        draining: s.isDraining === true,
        pausedRepos: Array.isArray(s.pausedRepos) ? s.pausedRepos.map(String) : [],
        autopilotPaused: s.isAutopilotPaused === true,
        autopilotPausedUntil: tsOf(s.autopilotPausedUntil),
        pauseReason: s.pauseReason && typeof s.pauseReason === 'object' ? jsonClean(s.pauseReason) : undefined,
        pauseSource: str(s.pauseSource),
        autopilotPauseSource: str(s.autopilotPauseSource),
        taskDelayMinutes: num(s.taskDelayMinutes) ?? 0,
        taskDelayUntil: tsOf(s.taskDelayUntil),
        autopilotTaskDelayMinutes: num(s.autopilotTaskDelayMinutes) ?? 0,
        autopilotTaskDelayUntil: tsOf(s.autopilotTaskDelayUntil),
        repoGate: gate ? create(RepoGateSchema, {
            chainId: str(gate.chainId),
            implementTaskId: str(gate.implementTaskId),
            submissionStatus: str(gate.submissionStatus),
            prUrl: str(gate.prUrl),
            prNumber: num(gate.prNumber) ?? 0,
            reason: str(gate.reason),
        }) : undefined,
    });
}

/** QueueStats as the queue ops' stats object (`coc queue` prints it). */
export function queueStatsRest(stats: QueueStats | undefined): Row {
    if (!stats) {return { queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0, total: 0, isPaused: false, isDraining: false, isAutopilotPaused: false };}
    const opt = (key: string, value: unknown) => (value === undefined || value === '' || value === 0 ? {} : { [key]: value });
    const gate = stats.repoGate;
    return {
        queued: stats.queued,
        running: stats.running,
        completed: stats.completed,
        failed: stats.failed,
        cancelled: stats.cancelled,
        total: stats.total,
        isPaused: stats.paused,
        ...opt('pausedUntil', msOf(stats.pausedUntil)),
        isDraining: stats.draining,
        ...(stats.pausedRepos.length ? { pausedRepos: [...stats.pausedRepos] } : {}),
        isAutopilotPaused: stats.autopilotPaused,
        ...opt('autopilotPausedUntil', msOf(stats.autopilotPausedUntil)),
        ...(stats.pauseReason ? { pauseReason: stats.pauseReason } : {}),
        ...opt('pauseSource', stats.pauseSource),
        ...opt('autopilotPauseSource', stats.autopilotPauseSource),
        ...opt('taskDelayMinutes', stats.taskDelayMinutes),
        ...opt('taskDelayUntil', msOf(stats.taskDelayUntil)),
        ...opt('autopilotTaskDelayMinutes', stats.autopilotTaskDelayMinutes),
        ...opt('autopilotTaskDelayUntil', msOf(stats.autopilotTaskDelayUntil)),
        ...(gate ? {
            repoGate: {
                chainId: gate.chainId,
                implementTaskId: gate.implementTaskId,
                ...opt('submissionStatus', gate.submissionStatus),
                ...opt('prUrl', gate.prUrl),
                ...opt('prNumber', gate.prNumber),
                ...opt('reason', gate.reason),
            },
        } : {}),
    };
}

export function repoQueueFromRow(row: Row): RepoQueue {
    return create(RepoQueueSchema, {
        repoId: str(row.repoId), rootPath: str(row.rootPath), paused: row.isPaused === true,
        queuedCount: num(row.queuedCount) ?? 0, runningCount: num(row.runningCount) ?? 0,
    });
}
