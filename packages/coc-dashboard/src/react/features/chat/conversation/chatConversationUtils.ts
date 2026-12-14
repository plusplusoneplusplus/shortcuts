import type { ClientConversationTurn } from '../../../types/dashboard';
import type { ChatProviderId } from '@plusplusoneplusplus/coc-client';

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
