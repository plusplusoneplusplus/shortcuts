import React from 'react';
import { WavyDivider } from './DateDivider';
import { CompactionSummaryDisclosure } from './CompactionSummaryDisclosure';
import { tr } from '../../../../i18n';

/** What a finished compaction reads as in the conversation, like the Claude app. */
export const COMPACTION_DIVIDER_LABEL = tr('chat.earlierMessagesSummarized');

/**
 * The display-only turn the server appends after a `/compact` (manual or queued). It carries only the counts line
 * and, when the provider returned one, the summary; it renders as a divider instead of a reply bubble.
 */
export function isCompactionResultTurn(turn: { role: string; displayOnly?: boolean; content?: string }): boolean {
    return turn.role === 'assistant' && turn.displayOnly === true && (turn.content ?? '').startsWith('Context compacted');
}

/**
 * Quiet wavy divider for a finished compaction; the details (counts) ride in
 * the hover title, and a stored summary stays one click away.
 */
export function CompactionDivider({ title, summary, wsId }: { title?: string; summary?: string; wsId?: string }) {
    return (
        <div data-testid="compaction-divider-block">
            <WavyDivider label={COMPACTION_DIVIDER_LABEL} title={title} testId="compaction-divider" />
            {summary && (
                <div className="-mt-2 mb-3 flex justify-center">
                    <CompactionSummaryDisclosure summary={summary} wsId={wsId} />
                </div>
            )}
        </div>
    );
}
