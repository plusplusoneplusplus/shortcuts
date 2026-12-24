import type { ProcessStore, ProcessHistoryOptions } from '@plusplusoneplusplus/forge';
import { isQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import { badRequest } from '../errors';

function readInteger(query: URLSearchParams, key: string, min: number, max: number): number | undefined {
    const values = query.getAll(key);
    if (values.length === 0) return undefined;
    const raw = values[0];
    const value = Number(raw);
    if (values.length !== 1 || !/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
        throw badRequest(`${key} must be an integer between ${min} and ${max}`);
    }
    return value;
}

export function parseChatHistoryQuery(query: URLSearchParams, initial = false): ProcessHistoryOptions {
    return {
        limit: readInteger(query, initial ? 'turnsLimit' : 'limit', 1, 200),
        ...(initial ? {} : { beforeTurnIndex: readInteger(query, 'beforeTurnIndex', 0, Number.MAX_SAFE_INTEGER) }),
    };
}

/** Queue-prefix compatibility stays on the owning store, never another server. */
export async function readChatHistory(
    store: Pick<ProcessStore, 'getProcessHistory'>,
    id: string,
    workspaceId?: string,
    options?: ProcessHistoryOptions,
): ReturnType<ProcessStore['getProcessHistory']> {
    let result = await store.getProcessHistory(id, workspaceId, options)
        ?? (isQueueProcessId(id) ? await store.getProcessHistory(toTaskId(id), workspaceId, options) : undefined);
    if (result?.process.metadata?.initialTurnPending === true && result.page.totalTurns === 0 && options?.light) {
        // Include the prompt, still with a bounded page if execution started meanwhile.
        result = await store.getProcessHistory(result.process.id, workspaceId, { ...options, light: false });
    }
    if (!result || result.process.metadata?.initialTurnPending !== true || result.page.totalTurns !== 0) return result;

    // The queued task owns the first turn until execution prepares its context.
    // Show its admitted prompt without writing a second copy into the transcript.
    const { process } = result;
    const turn = { role: 'user' as const, content: process.fullPrompt, timestamp: process.startTime, turnIndex: 0, timeline: [] };
    const turns = options?.beforeTurnIndex === undefined || options.beforeTurnIndex > 0 ? [turn] : [];
    return {
        process,
        page: { ...result.page, turns, oldestTurnIndex: turns.length ? 0 : null, totalTurns: 1 },
    };
}
