import type { ConversationTurn, ProcessCompactionState } from '@plusplusoneplusplus/forge';

/**
 * True when the provider compacted the context on its own during this turn
 * (a completed 'compaction' timeline item), which may have dropped earlier
 * injected context blocks.
 */
export function hasProviderCompaction(turn: ConversationTurn | undefined): boolean {
    return turn?.role === 'assistant'
        && (turn.timeline ?? []).some(item => item.type === 'compaction' && item.compaction?.phase === 'completed');
}

/**
 * Compaction signals settle independently: inspect the transcript (the
 * `/compact` result turn and provider-run compactions) and metadata.
 */
export function hasCompactionSince(
    turns: ConversationTurn[],
    turnIndex: number,
    timestamp: unknown,
    compaction: ProcessCompactionState | undefined,
): boolean {
    if (turns.slice(turnIndex + 1).some(turn => (turn.role === 'assistant' && turn.displayOnly === true) || hasProviderCompaction(turn))) {
        return true;
    }
    if (compaction?.state !== 'completed' || !compaction.completedAt) return false;
    const completedMs = Date.parse(compaction.completedAt);
    const injectedMs = timestamp instanceof Date ? timestamp.getTime() : Date.parse(String(timestamp));
    return Number.isFinite(completedMs) && (!Number.isFinite(injectedMs) || completedMs > injectedMs);
}
