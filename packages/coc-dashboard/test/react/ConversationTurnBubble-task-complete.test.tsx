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

describe('a reply stored as "(No text response)" with a task_complete summary', () => {
    it('shows the answer once, with the Task complete line and no placeholder', () => {
        render(<ConversationTurnBubble turn={{ role: 'assistant', content: '(No text response)', streaming: false, timeline: [completion('CHERRY')] }} />);
        expect(screen.queryByText('(No text response)')).toBeNull();
        expect(screen.getAllByText('CHERRY')).toHaveLength(1);
        expect(screen.getByTestId('task-complete-message').textContent?.trim()).toBe('✓Task completeCHERRY');
    });

    it('keeps the placeholder when there is no summary', () => {
        render(<ConversationTurnBubble turn={{ role: 'assistant', content: '(No text response)', streaming: false, timeline: [] }} />);
        expect(screen.getByText('(No text response)')).toBeTruthy();
    });

    it('shows a stored summary once when it is the reply text', () => {
        render(<ConversationTurnBubble turn={{ role: 'assistant', content: 'CHERRY', streaming: false, timeline: [completion('CHERRY')] }} />);
        expect(screen.getAllByText('CHERRY')).toHaveLength(1);
        expect(screen.getByTestId('task-complete-message').textContent).toBe('✓Task complete');
    });
});

describe('task_complete repeats only text already displayed in this reply', () => {
    beforeEach(() => { settings.toolCompactness = 0; });

    it('keeps only Task complete for a fully repeated haiku', () => {
        mount([{ type: 'content', content: haiku }, completion(haiku)]);
        expect(screen.getByTestId('task-complete-message').textContent).toBe('✓Task complete');
        expect(screen.getAllByText(/Autumn rain falls soft/)).toHaveLength(1);
    });

    it.each([`${haiku}\n\nA new note.`, `A new note.\n\n${haiku}`])(
        'removes the whole repeated haiku paragraph and retains the new paragraph: %s', summary => {
            mount([{ type: 'content', content: haiku }, completion(summary)]);
            const message = screen.getByTestId('task-complete-message');
            expect(message.textContent).toContain('A new note.');
            expect(message.textContent).not.toContain('Autumn rain falls soft');
        },
    );

    it.each(['Changed a.ts.', '- a.ts', 'a.ts b.ts'])(
        'keeps the entire a.ts and b.ts list after %s', previous => {
            mount([{ type: 'content', content: previous }, completion('- a.ts\n- b.ts')]);
            const list = screen.getByTestId('task-complete-message').querySelector('ul')!;
            expect([...list.children].map(item => item.textContent)).toEqual(['a.ts', 'b.ts']);
        },
    );

    it('keeps a paragraph with one repeated sentence unchanged', () => {
        mount([{ type: 'content', content: 'Rain falls.' }, completion('**Rain** falls. Keep **this note**.')]);
        const message = screen.getByTestId('task-complete-message');
        expect(message.querySelector('p')?.textContent).toBe('Rain falls. Keep this note.');
        expect(message.querySelector('strong')?.textContent).toBe('Rain');
        expect(screen.getByText('this note').tagName).toBe('STRONG');
    });

    it.each([
        '- Rain falls.\n- The leaves shine.',
        '```txt\nRain falls.\nThe leaves shine.\n```',
        '> Rain falls.\n>\n> The leaves shine.',
        '| Rain | Leaves |\n| --- | --- |\n| falls | shine |',
    ])('hides a fully repeated top-level block: %s', summary => {
        mount([{ type: 'content', content: summary }, completion(summary)]);
        expect(screen.getByTestId('task-complete-message').textContent).toBe('✓Task complete');
    });

    it.each([
        ['- Rain falls.', '- Rain falls.\n- The leaves shine.'],
        ['```txt\nRain falls.\n```', '```txt\nRain falls.\nThe leaves shine.\n```'],
        ['> Rain falls.', '> Rain falls.\n>\n> The leaves shine.'],
        ['| Rain | Leaves |\n| --- | --- |\n| falls | dim |', '| Rain | Leaves |\n| --- | --- |\n| falls | shine |'],
    ])('keeps a partly repeated block unchanged: %s', (previous, summary) => {
        const { container } = mount([{ type: 'content', content: previous }, completion(summary)]);
        const html = screen.getByTestId('task-complete-markdown').innerHTML;
        const other = render(<TaskCompleteMessage summary={summary} />);
        expect(other.container.querySelector('[data-testid="task-complete-markdown"]')?.innerHTML).toBe(html);
        expect(container.querySelector('[data-testid="task-complete-markdown"]')?.textContent).toContain('Rain');
    });

    it('hides the heading over a fully hidden block', () => {
        mount([{ type: 'content', content: haiku }, completion(`## Haiku\n\n${haiku}`)]);
        expect(screen.getByTestId('task-complete-message').textContent).toBe('✓Task complete');
    });

    it('keeps the heading when a new sentence above the haiku remains', () => {
        mount([{ type: 'content', content: haiku }, completion(`## Haiku\n\nA new note.\n\n${haiku}`)]);
        const message = screen.getByTestId('task-complete-message');
        expect(message.querySelector('h2')?.textContent).toBe('Haiku');
        expect(message.textContent).toContain('A new note.');
        expect(message.textContent).not.toContain('Autumn rain');
    });

    it('hides headings with their hidden subsections without hiding the next section', () => {
        mount([{ type: 'content', content: haiku }, completion(`# Poetry\n\n## Haiku\n\n${haiku}\n\n# Findings\n\nA new note.`)]);
        const message = screen.getByTestId('task-complete-message');
        expect([...message.querySelectorAll('h1, h2')].map(heading => heading.textContent)).toEqual(['Findings']);
        expect(message.textContent).toContain('A new note.');
    });

    it('keeps a heading without a section to hide', () => {
        mount([{ type: 'content', content: haiku }, completion('## Findings')]);
        expect(screen.getByTestId('task-complete-message').querySelector('h2')?.textContent).toBe('Findings');
    });

    it('reuses the visible HTML snapshot when unrelated bubble props change', () => {
        const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
        try {
            const turn: ClientConversationTurn = { role: 'assistant', content: '', streaming: false,
                timeline: [{ type: 'content', content: haiku }, completion(haiku)] };
            const { rerender } = render(<ConversationTurnBubble turn={turn} turnIndex={0} />);
            const count = parse.mock.calls.length;
            expect(count).toBeGreaterThan(0);
            rerender(<ConversationTurnBubble turn={turn} turnIndex={1} />);
            expect(parse).toHaveBeenCalledTimes(count);
        } finally {
            parse.mockRestore();
        }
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
