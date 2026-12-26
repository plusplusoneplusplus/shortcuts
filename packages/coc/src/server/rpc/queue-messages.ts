/**
 * The queue task rows and the queue's stats, as `coc queue` prints them, from the queue.proto messages,
 * and a row as the QueueTask of a new chat.
 */
import { create, type JsonObject } from '@bufbuild/protobuf';
import { timestampDate, timestampFromMs, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    QueueTaskSchema, scopeName,
    type PauseMarker, type QueueItem, type QueueStats, type QueueTask,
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

export function queueItemRow(item: QueueItem): Row | undefined {
    if (item.kind.case === 'task') {return queueTaskRow(item.kind.value);}
    if (item.kind.case === 'pauseMarker') {return pauseMarkerRow(item.kind.value);}
    return undefined;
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

