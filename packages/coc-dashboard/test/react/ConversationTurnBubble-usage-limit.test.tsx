/** A chat waiting out a usage limit shows only the retry banner: no repeated error, no partial notice. */

import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { ConversationTurnBubble } from '../../src/react/features/chat/conversation/ConversationTurnBubble';
import type { ClientConversationTurn } from '../../src/react/types/dashboard';

vi.mock('../../src/react/hooks/preferences/useDisplaySettings', () => ({
    useDisplaySettings: () => ({ showReportIntent: false }),
}));
vi.mock('../../src/react/shared/MarkdownView', () => ({
    MarkdownView: ({ html }: { html: string }) => <div className="markdown-body" dangerouslySetInnerHTML={{ __html: html }} />,
}));

const LIMIT = "Error: You've hit your usage limit. Try again at 5:05 PM.";
const turn = (o: Partial<ClientConversationTurn>): ClientConversationTurn => ({
    role: 'assistant', content: '', timestamp: '2026-01-15T10:30:00Z', streaming: false, timeline: [], ...o,
});

describe('ConversationTurnBubble while waiting on a usage limit', () => {
    it('hides the usage-limit error reply', () => {
        const { container } = render(<ConversationTurnBubble turn={turn({ content: LIMIT })} waitingOnUsageLimit />);
        expect(container.textContent).toBe('');
    });

    it('shows the error reply when the chat is not waiting', () => {
        const { container } = render(<ConversationTurnBubble turn={turn({ content: LIMIT })} />);
        expect(container.textContent).toContain('usage limit');
    });

    it('keeps another failure visible even while waiting', () => {
        const { container } = render(<ConversationTurnBubble turn={turn({ content: 'Error: model not found' })} waitingOnUsageLimit />);
        expect(container.textContent).toContain('model not found');
    });

    it('keeps real partial text but drops the partial-response notice', () => {
        const partial = turn({ content: 'Here is what I found so far.', interrupted: true, interruptionReason: "You've hit your usage limit." });
        const waiting = render(<ConversationTurnBubble turn={partial} waitingOnUsageLimit />);
        expect(waiting.container.textContent).toContain('Here is what I found so far.');
        expect(waiting.container.textContent).not.toContain('Partial response preserved');
        const normal = render(<ConversationTurnBubble turn={partial} />);
        expect(normal.container.textContent).toContain('Partial response preserved');
    });
});
