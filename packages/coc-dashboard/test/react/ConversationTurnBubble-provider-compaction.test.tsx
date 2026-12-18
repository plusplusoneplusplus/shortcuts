/**
 * Provider-run compaction notices on an assistant turn: compactions the
 * provider ran on its own during the reply ('compaction' timeline items), live
 * while it streams and kept afterwards.
 */

import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { ConversationTurnBubble } from '../../src/react/features/chat/conversation/ConversationTurnBubble';
import {
    describeProviderCompaction,
    upsertCompactionTimelineItem,
} from '../../src/react/features/chat/conversation/providerCompaction';
import type { ClientConversationTurn, ClientProviderCompaction, ClientTimelineItem } from '../../src/react/types/dashboard';

vi.mock('../../src/react/hooks/preferences/useDisplaySettings', () => ({
    useDisplaySettings: () => ({ showReportIntent: false }),
}));

vi.mock('../../src/react/shared/MarkdownView', () => ({
    MarkdownView: ({ html }: { html: string }) => (
        <div data-testid="markdown-view" dangerouslySetInnerHTML={{ __html: html }} />
    ),
}));

const done: ClientProviderCompaction = {
    id: 'a1', phase: 'completed', trigger: 'threshold', execution: 'background', tokensBefore: 152_000, tokensAfter: 41_000,
};

function reply(timeline: ClientTimelineItem[], streaming = false): ClientConversationTurn {
    return {
        role: 'assistant',
        content: 'All done.',
        timestamp: '2026-12-12T00:00:00Z',
        streaming,
        timeline: [{ type: 'content', timestamp: '2026-12-12T00:00:00Z', content: 'All done.' }, ...timeline],
    };
}

describe('provider compaction notices', () => {
    it('describes each phase', () => {
        expect(describeProviderCompaction(done, false)).toBe('Context compacted automatically · 152.0k → 41.0k tokens');
        expect(describeProviderCompaction({ ...done, tokensAfter: undefined }, false)).toBe('Context compacted automatically · from 152.0k tokens');
        expect(describeProviderCompaction({ id: 'x', phase: 'completed', trigger: 'other' }, false)).toBe('Context compacted automatically');
        expect(describeProviderCompaction({ ...done, phase: 'started' }, true)).toBe('Compacting context in the background…');
        expect(describeProviderCompaction({ ...done, phase: 'started', execution: 'blocking' }, true)).toBe('Compacting context…');
        expect(describeProviderCompaction({ ...done, phase: 'started' }, false)).toBe('Context compaction result was not recorded');
        expect(describeProviderCompaction({ ...done, phase: 'failed', error: 'timed out' }, false)).toBe('Automatic context compaction failed: timed out');
    });

    it('upserts a compaction by id, keeping fields the update leaves out', () => {
        const started = upsertCompactionTimelineItem([], { id: 'a1', phase: 'started', trigger: 'threshold', tokensBefore: 9 });
        expect(started).toHaveLength(1);
        const settled = upsertCompactionTimelineItem(started, { id: 'a1', phase: 'completed', trigger: 'threshold', tokensAfter: 3 });
        expect(settled).toHaveLength(1);
        expect(settled[0].compaction).toEqual({ id: 'a1', phase: 'completed', trigger: 'threshold', tokensBefore: 9, tokensAfter: 3 });
        expect(upsertCompactionTimelineItem(settled, { id: 'a2', phase: 'failed', trigger: 'other' })).toHaveLength(2);
    });

    it('shows a finished compaction as a quiet divider with the counts on hover', () => {
        const { getAllByTestId, queryByTestId } = render(
            <ConversationTurnBubble turn={reply([{ type: 'compaction', timestamp: '2026-12-12T00:00:01Z', compaction: done }])} />,
        );
        const dividers = getAllByTestId('compaction-divider');
        expect(dividers).toHaveLength(1);
        expect(dividers[0].getAttribute('role')).toBe('separator');
        expect(dividers[0].textContent).toBe('Earlier messages summarized');
        expect(dividers[0].querySelector('[title]')?.getAttribute('title')).toBe('Context compacted automatically · 152.0k → 41.0k tokens');
        expect(queryByTestId('provider-compaction-notice')).toBeNull();
    });

    it('keeps a failed compaction as a notice line', () => {
        const { getByTestId } = render(
            <ConversationTurnBubble turn={reply([{ type: 'compaction', timestamp: '2026-12-12T00:00:01Z', compaction: { ...done, phase: 'failed', error: 'boom' } }])} />,
        );
        expect(getByTestId('provider-compaction-notice').textContent).toContain('Automatic context compaction failed: boom');
    });

    it('shows a spinner while a compaction runs in a streaming reply', () => {
        const { getByTestId } = render(
            <ConversationTurnBubble turn={reply([{ type: 'compaction', timestamp: '2026-12-12T00:00:01Z', compaction: { ...done, phase: 'started' } }], true)} />,
        );
        const notice = getByTestId('provider-compaction-notice');
        expect(notice.textContent).toContain('Compacting context in the background…');
        expect(notice.querySelector('[aria-label="Loading"]')).toBeTruthy();
    });

    it('does not describe an unfinished historical record as running', () => {
        const { getByTestId } = render(
            <ConversationTurnBubble turn={reply([{ type: 'compaction', timestamp: '2026-12-12T00:00:01Z', compaction: { ...done, phase: 'started' } }])} />,
        );
        const notice = getByTestId('provider-compaction-notice');
        expect(notice.textContent).toContain('Context compaction result was not recorded');
        expect(notice.querySelector('[aria-label="Loading"]')).toBeNull();
    });

    it('renders nothing for a reply without compactions', () => {
        const { queryByTestId } = render(<ConversationTurnBubble turn={reply([])} />);
        expect(queryByTestId('provider-compaction-notices')).toBeNull();
    });
});
