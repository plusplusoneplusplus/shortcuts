import type { ClientConversationTurn } from '../../../types/dashboard';
import type { ChatProviderId } from '@plusplusoneplusplus/coc-shared/coc';

/**
 * Extract conversation turns from a process/queue API response.
 *
 * Checks multiple response shapes in priority order:
 *   1. process.conversationTurns
 *   2. data.conversation
 *   3. data.turns
 *   4. Synthetic turns from process.fullPrompt / process.result
 *   5. Fallback from task.payload.prompt
 */
export function getConversationTurns(data: any, task?: any): ClientConversationTurn[] {
    const turns = readConversationTurns(data, task);
    // A stopped or finished run streams nothing more. A turn read while the
    // server was still settling it can carry `streaming`, which would keep
    // "Responding…" on screen until the next reload.
    return STOPPED_STATUSES.has(String(data?.process?.status)) && turns.some(t => t.streaming)
        ? turns.map(t => (t.streaming ? { ...t, streaming: false } : t))
        : turns;
}

/** Process statuses after which no turn is still streaming. */
const STOPPED_STATUSES = new Set(['completed', 'failed', 'cancelled', 'cancelling']);

function readConversationTurns(data: any, task?: any): ClientConversationTurn[] {
    const process = data?.process;
    if (data?.history || typeof data?.historyRevision === 'number') {
        return process?.conversationTurns ?? data?.turns ?? [];
    }
    if (process?.conversationTurns && Array.isArray(process.conversationTurns) && process.conversationTurns.length > 0) {
        return process.conversationTurns;
    }
    if (Array.isArray(data?.conversation) && data.conversation.length > 0) {
        return data.conversation;
    }
    if (Array.isArray(data?.turns) && data.turns.length > 0) {
        return data.turns;
    }
    if (process) {
        const synthetic: ClientConversationTurn[] = [];
        const userContent = process.fullPrompt || process.promptPreview;
        if (userContent) {
            synthetic.push({ role: 'user', content: userContent, timestamp: process.startTime || undefined, turnIndex: 0, timeline: [] });
        }
        if (process.result) {
            synthetic.push({ role: 'assistant', content: process.result, timestamp: process.endTime || undefined, turnIndex: userContent ? 1 : 0, timeline: [] });
        }
        return synthetic;
    }
    if (task?.payload?.prompt) {
        return [{ role: 'user', content: task.payload.prompt, turnIndex: 0, timeline: [] }];
    }
    return [];
}

export function getRetryProvider(
    turns: readonly ClientConversationTurn[],
    confirmedProvider?: ChatProviderId | null,
): ChatProviderId | undefined {
    if (confirmedProvider) return confirmedProvider;
    for (let i = turns.length - 1; i >= 0; i--) {
        if (turns[i].role === 'user') {
            return turns[i].provider;
        }
    }
    return undefined;
}

/** How long after a chat was stopped the server may still be saving its reply. */
const STOP_SETTLE_WINDOW_MS = 30_000;

/**
 * True while a Stop is still being saved: the run is 'cancelling', or it was
 * cancelled moments ago and its reply has not been written yet. Such a chat
 * gets no more stream events, so the caller re-reads it until this is false.
 */
export function isStopSettling(
    status: string | undefined,
    turns: readonly ClientConversationTurn[],
    endTime: string | Date | undefined,
    now = Date.now(),
): boolean {
    if (status === 'cancelling') return true;
    if (status !== 'cancelled') return false;
    const ended = endTime ? new Date(endTime).getTime() : NaN;
    if (Number.isFinite(ended) && now - ended > STOP_SETTLE_WINDOW_MS) return false;
    const last = turns[turns.length - 1];
    if (!last || last.role === 'user') return true;
    return last.role === 'assistant' && !last.interrupted && !last.content && !last.timeline?.length;
}

/**
 * Merge a read of the stored conversation into the turns on screen without
 * losing text. A stored assistant turn that is only a shorter start of the
 * same turn on screen (a throttled streaming write that stopped early) keeps
 * the longer copy; a copy that differs in any other way is a real rewrite
 * and wins. `stale` lists the turn indexes that kept the screen copy, so the
 * caller can read again until the store catches up.
 */
export function keepLongerTurns(
    onScreen: readonly ClientConversationTurn[],
    stored: ClientConversationTurn[],
): { turns: ClientConversationTurn[]; stale: number[] } {
    const stale: number[] = [];
    const byIndex = new Map<number, ClientConversationTurn>();
    for (const turn of onScreen) {
        if (turn.role === 'assistant' && turn.turnIndex != null) byIndex.set(turn.turnIndex, turn);
    }
    if (byIndex.size === 0) return { turns: stored, stale };
    const turns = stored.map(turn => {
        const shown = turn.role === 'assistant' && turn.turnIndex != null ? byIndex.get(turn.turnIndex) : undefined;
        if (!shown || shown.content.length <= turn.content.length || !shown.content.startsWith(turn.content)) return turn;
        stale.push(turn.turnIndex!);
        return { ...turn, content: shown.content, timeline: shown.timeline, toolCalls: shown.toolCalls ?? turn.toolCalls, streaming: shown.streaming };
    });
    return { turns, stale };
}
