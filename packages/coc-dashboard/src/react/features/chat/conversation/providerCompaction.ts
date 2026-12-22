import { formatTokenCount } from '../../../ui/ContextUsagePopover';
import type { ClientProviderCompaction, ClientTimelineItem } from '../../../types/dashboard';
import { tr } from '../../../../i18n';

/** The provider-run compactions recorded on a turn's timeline, in order. */
export function providerCompactions(timeline: ClientTimelineItem[] | undefined): ClientProviderCompaction[] {
    return (timeline ?? [])
        .filter(item => item.type === 'compaction' && item.compaction)
        .map(item => item.compaction!);
}

/** One line of text for a provider-run compaction. */
export function describeProviderCompaction(compaction: ClientProviderCompaction, streaming: boolean): string {
    if (compaction.phase === 'failed') {
        return tr('chat.automaticContextCompactionFailedValue', { value: compaction.error ? `: ${compaction.error}` : '' });
    }
    if (compaction.phase === 'started') {
        if (streaming) {
            return compaction.execution === 'background' ? tr('chat.compactingContextInTheBackground') : tr('chat.compactingContext');
        }
        return tr('chat.contextCompactionResultWasNotRecorded');
    }
    const { tokensBefore, tokensAfter } = compaction;
    const counts = tokensBefore != null && tokensAfter != null
        ? ` ${tr('chat.tokensBeforeTokensAfterTokens', { tokensBefore: formatTokenCount(tokensBefore), tokensAfter: formatTokenCount(tokensAfter) })}`
        : tokensBefore != null ? ` ${tr('chat.fromTokensBeforeTokens', { tokensBefore: formatTokenCount(tokensBefore) })}` : '';
    return tr('chat.contextCompactedAutomaticallyCounts', { counts });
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
