import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ConversationTurnBubble } from '../../src/react/features/chat/conversation/ConversationTurnBubble';
import { TaskCompleteMessage } from '../../src/react/features/chat/conversation/tool-calls/TaskCompleteBody';
import type { ClientConversationTurn } from '../../src/react/types/dashboard';

const settings = vi.hoisted(() => ({ toolCompactness: 0 }));
vi.mock('../../src/react/hooks/preferences/useDisplaySettings', () => ({
    useDisplaySettings: () => ({ ...settings, showReportIntent: false }),
}));
vi.mock('../../src/react/shared/MarkdownView', () => ({
    MarkdownView: ({ html }: { html: string }) => <div dangerouslySetInnerHTML={{ __html: html }} />,
}));

const haiku = 'Autumn rain falls soft\nLeaves drift across the still pond\nClouds veil the pale moon';
function completion(summary: string) {
    return { type: 'tool-complete' as const, toolCall: {
        id: 'done', toolName: 'task_complete', args: { summary }, result: summary, status: 'completed',
    } };
}
function mount(timeline: ClientConversationTurn['timeline']) {
    return render(<ConversationTurnBubble turn={{ role: 'assistant', content: '', streaming: false, timeline }} />);
}

describe('task_complete repeats only text already displayed in this reply', () => {
    beforeEach(() => { settings.toolCompactness = 0; });

    it('keeps only Task complete for a fully repeated haiku', () => {
        mount([{ type: 'content', content: haiku }, completion(haiku)]);
        expect(screen.getByTestId('task-complete-message').textContent).toBe('✓Task complete');
        expect(screen.getAllByText(/Autumn rain falls soft/)).toHaveLength(1);
    });

    it.each([
        [`${haiku}\n\nA new note.`, 'A new note.'],
        ['Rain falls. The leaves shine.', 'The leaves shine.'],
        ['Rain falls.\nThe leaves shine.', 'The leaves shine.'],
        ['- Rain falls.\n- The leaves shine.', 'The leaves shine.'],
    ])('retains new content from a partly repeated summary: %s', (summary, remaining) => {
        mount([{ type: 'content', content: `${haiku}\n\nRain falls.` }, completion(summary)]);
        const message = screen.getByTestId('task-complete-message');
        expect(message.textContent).toContain(remaining);
        expect(message.textContent).not.toContain('Autumn rain falls soft');
        expect(message.textContent).not.toContain('Rain falls.');
    });

    it('ignores whitespace, headings, emphasis, quote and code marks', () => {
        mount([{ type: 'content', content: '## Autumn rain\n\n**Leaves** drift `softly`.' },
            completion('> Autumn   rain\n\n_Leaves_\ndrift **softly**.')]);
        expect(screen.getByTestId('task-complete-message').textContent).toBe('✓Task complete');
    });

    it('retains genuinely new summaries and words that only match part of another word', () => {
        mount([{ type: 'content', content: 'The rainfall starts.' }, completion('Rain.\n\nAll tests passed.')]);
        expect(screen.getByTestId('task-complete-message').textContent).toContain('Rain.');
        expect(screen.getByTestId('task-complete-message').textContent).toContain('All tests passed.');
    });

    it('keeps new formatting around new content in a partly repeated paragraph', () => {
        mount([{ type: 'content', content: 'Rain falls.' }, completion('**Rain** falls. Keep **this note**.')]);
        const message = screen.getByTestId('task-complete-message');
        expect(message.textContent).not.toContain('Rain');
        expect(message.querySelector('strong')?.textContent).toBe('');
        expect(message.querySelectorAll('strong')[1]?.textContent).toBe('this note');
    });

    it('does not suppress content that appears after the completion', () => {
        mount([completion(haiku), { type: 'content', content: haiku }]);
        expect(screen.getByTestId('task-complete-message').textContent).toContain(haiku.replace(/\n/g, ''));
    });

    it('does not compare a summary to hidden tool results', () => {
        mount([{ type: 'tool-complete', toolCall: { id: 'read', toolName: 'view', result: haiku, status: 'completed' } }, completion(haiku)]);
        expect(screen.getByTestId('task-complete-message').textContent).toContain(haiku.replace(/\n/g, ''));
    });

    it('does not compare a summary to text collapsed by Whisper mode', () => {
        settings.toolCompactness = 3;
        mount([{ type: 'content', content: haiku },
            { type: 'tool-complete', toolCall: { id: 'read', toolName: 'view', args: { path: 'notes.txt' }, result: 'Read.', status: 'completed' } },
            { type: 'content', content: 'Finished reading.' }, completion(haiku)]);
        expect(screen.getByTestId('task-complete-message').textContent).toContain(haiku.replace(/\n/g, ''));
    });

    it('keeps links and images even when their labels repeat', () => {
        render(<TaskCompleteMessage summary={'[Report](https://example.com/new)\n\n![Rain](https://example.com/rain.png)'} visibleHtml={['<p>Report Rain</p>']} />);
        expect(screen.getByTestId('task-complete-message').querySelector('a')?.getAttribute('href')).toBe('https://example.com/new');
        expect(screen.getByTestId('task-complete-message').querySelector('img')).toBeTruthy();
    });
});
