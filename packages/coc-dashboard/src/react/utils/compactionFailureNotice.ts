import type { ClientConversationTurn } from '../types/dashboard';

/** Persisted `metadata.compaction` fields the failure note reads. */
export interface PersistedCompactionState {
    state?: string;
    error?: string;
    startedAt?: string;
    completedAt?: string;
}

/** Process fields that record when the latest run settled. */
export interface CompactionNoticeProcess {
    status?: string;
    endTime?: string | Date | null;
}

function toMs(value: unknown): number | undefined {
    if (value instanceof Date) {return Number.isFinite(value.getTime()) ? value.getTime() : undefined;}
    if (typeof value !== 'string' || !value) {return undefined;}
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
}

/**
 * True when real work finished AFTER the failed compaction settled, so the
 * "Compaction didn't run" note is stale. A newer successful compaction replaces
 * `metadata.compaction` itself, so it needs no check here.
 *
 * Signals, strictly newer than the failure's `completedAt` (or `startedAt` for
 * older records):
 * - the process settled as `completed` with a newer `endTime` (the server sets
 *   both when a turn ends; a compaction restores status without touching it);
 * - a settled assistant reply with a newer `timestamp` (the server stamps the
 *   final reply when the turn ends). Streaming, stopped, errored and
 *   display-only turns do not count, and the newest reply only counts while the
 *   process is not `failed`/`cancelled`.
 *
 * A turn that only started (user message, streaming reply, `running` status)
 * never counts. Missing or invalid timestamps never hide the note.
 */
export function isCompactionFailureSuperseded(
    compaction: PersistedCompactionState | undefined,
    turns: readonly ClientConversationTurn[] | undefined,
    process?: CompactionNoticeProcess | null,
): boolean {
    if (compaction?.state !== 'failed') {return false;}
    const failedAt = toMs(compaction.completedAt) ?? toMs(compaction.startedAt);
    if (failedAt === undefined) {return false;}

    if (process?.status === 'completed') {
        const ended = toMs(process.endTime);
        if (ended !== undefined && ended > failedAt) {return true;}
    }

    const list = turns ?? [];
    const processEndedBadly = process?.status === 'failed' || process?.status === 'cancelled';
    for (let i = list.length - 1; i >= 0; i--) {
        const turn = list[i];
        if (turn.role !== 'assistant' || turn.streaming || turn.displayOnly
            || turn.interrupted || turn.isError || turn.deletedAt) {continue;}
        const at = toMs(turn.timestamp);
        if (at === undefined || at <= failedAt) {continue;}
        const isNewestTurn = i === list.length - 1;
        if (isNewestTurn && processEndedBadly) {continue;}
        return true;
    }
    return false;
}
