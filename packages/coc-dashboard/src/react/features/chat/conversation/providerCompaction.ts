import { formatTokenCount } from '../../../ui/ContextUsagePopover';
import type { ClientProviderCompaction, ClientTimelineItem } from '../../../types/dashboard';

/** The provider-run compactions recorded on a turn's timeline, in order. */
export function providerCompactions(timeline: ClientTimelineItem[] | undefined): ClientProviderCompaction[] {
    return (timeline ?? [])
        .filter(item => item.type === 'compaction' && item.compaction)
        .map(item => item.compaction!);
}

/** One line of text for a provider-run compaction. */
export function describeProviderCompaction(compaction: ClientProviderCompaction, streaming: boolean): string {
    if (compaction.phase === 'failed') {
        return `Automatic context compaction failed${compaction.error ? `: ${compaction.error}` : ''}`;
    }
    if (compaction.phase === 'started') {
        if (streaming) {
            return compaction.execution === 'background' ? 'Compacting context in the background…' : 'Compacting context…';
        }
        return 'Context compaction started in the background';
    }
    const { tokensBefore, tokensAfter } = compaction;
    const counts = tokensBefore != null && tokensAfter != null
        ? ` · ${formatTokenCount(tokensBefore)} → ${formatTokenCount(tokensAfter)} tokens`
        : tokensBefore != null ? ` · from ${formatTokenCount(tokensBefore)} tokens` : '';
    return `Context compacted automatically${counts}`;
}

/**
 * Add a provider compaction to a timeline, or update the item with the same
 * id in place (fields the update leaves out are kept).
 */
export function upsertCompactionTimelineItem(
    timeline: ClientTimelineItem[],
    compaction: ClientProviderCompaction,
): ClientTimelineItem[] {
    const index = timeline.findIndex(item => item.type === 'compaction' && item.compaction?.id === compaction.id);
    if (index === -1) {
        return [...timeline, { type: 'compaction', timestamp: new Date().toISOString(), compaction }];
    }
    const next = [...timeline];
    next[index] = { ...next[index], compaction: { ...next[index].compaction!, ...compaction } };
    return next;
}
