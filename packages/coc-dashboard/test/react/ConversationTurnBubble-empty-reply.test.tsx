import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ConversationTurnBubble } from '../../src/react/features/chat/conversation/ConversationTurnBubble';

vi.mock('../../src/react/shared/MarkdownView', () => ({
    MarkdownView: ({ html }: { html: string }) => <div dangerouslySetInnerHTML={{ __html: html }} />,
}));

describe('a reply stored as "(No text response)" with emptyReplyNote', () => {
    it('shows the note at reply size and muted, in place of the stored text, with the reply actions', () => {
        render(<ConversationTurnBubble emptyReplyNote turn={{ role: 'assistant', content: '(No text response)', streaming: false, timeline: [] }} />);
        const note = screen.getByTestId('empty-reply-note');
        expect(note.textContent).toBe('Finished without a written answer.');
        expect(note.className).toContain('text-ink-faint');
        expect(note.className).not.toContain('text-xs');
        expect(screen.queryByText('(No text response)')).toBeNull();
        expect(screen.getByTestId('bubble-more-btn')).toBeTruthy();
    });

    it('keeps the stored text without the flag', () => {
        render(<ConversationTurnBubble turn={{ role: 'assistant', content: '(No text response)', streaming: false, timeline: [] }} />);
        expect(screen.getByText('(No text response)')).toBeTruthy();
    });
});
