/**
 * The live "Responding…" line shows the running reply's newest note between
 * tool calls, replaces it when a newer note lands, and goes away when the turn
 * ends. Covers Claude, Codex and Copilot timeline shapes, every tool
 * compactness level, and the shared ConversationArea path used by the thread
 * panel, project chat and ordinary chats.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import { createRef } from 'react';
import { ConversationTurnBubble } from '../../src/react/features/chat/conversation/ConversationTurnBubble';
import { ConversationArea } from '../../src/react/features/chat/ConversationArea';
import { getLatestProgressNote, progressNoteText } from '../../src/react/features/chat/conversation/latestProgressNote';
import type { ClientConversationTurn } from '../../src/react/types/dashboard';

const displaySettings = { showReportIntent: false, toolCompactness: 3 as 0 | 1 | 2 | 3, groupSingleLineMessages: true };
vi.mock('../../src/react/hooks/preferences/useDisplaySettings', () => ({
    useDisplaySettings: () => displaySettings,
    invalidateDisplaySettings: vi.fn(),
}));
vi.mock('../../src/react/shared/MarkdownView', () => ({
    MarkdownView: ({ html }: { html: string }) => <div data-testid="markdown-view" dangerouslySetInnerHTML={{ __html: html }} />,
}));
vi.mock('../../src/react/features/chat/hooks/useMessageNavigation', () => ({
    useMessageNavigation: () => ({ currentTurnIndex: null, navHintVisible: false }),
}));

const T = '2026-01-15T10:00:00Z';
type Item = NonNullable<ClientConversationTurn['timeline']>[number];

function note(content: string): Item {
    return { type: 'content', timestamp: T, content } as Item;
}
function tool(id: string, toolName: string, args: Record<string, unknown>, done = true): Item[] {
    const start = { id, toolName, args, status: 'running', startTime: T };
    const items = [{ type: 'tool-start', timestamp: T, toolCall: start }] as Item[];
    if (done) items.push({ type: 'tool-complete', timestamp: T, toolCall: { ...start, status: 'completed', result: 'ok', endTime: T } } as Item);
    return items;
}

/** Timeline shapes seen from each provider: tool names and event order differ, notes are plain content items. */
const providers = {
    claude: (id: string, done?: boolean) => tool(id, 'Bash', { command: 'git status' }, done),
    codex: (id: string, done?: boolean) => tool(id, 'shell', { command: ['bash', '-lc', 'git status'] }, done),
    copilot: (id: string, done?: boolean) => tool(id, 'bash', { command: 'git status', description: 'status' }, done),
} as const;

function streamingTurn(timeline: Item[], overrides: Partial<ClientConversationTurn> = {}): ClientConversationTurn {
    return { role: 'assistant', content: '', timestamp: T, streaming: true, timeline, ...overrides };
}

function indicator(container: HTMLElement) {
    return container.querySelector('.streaming-indicator') as HTMLElement | null;
}

beforeEach(() => {
    displaySettings.toolCompactness = 3;
    displaySettings.groupSingleLineMessages = true;
});

describe('getLatestProgressNote', () => {
    const c = (key: string, html: string, parentToolId?: string) => ({ kind: 'content', key, html, parentToolId });
    const t = (key: string) => ({ kind: 'tool', key, toolId: key });

    it('returns the newest top-level note followed by tool work', () => {
        const chunks = [c('content-0', '<p>Old</p>'), t('a'), c('content-2', '<p>New <code>x</code></p>'), t('b')];
        expect(getLatestProgressNote(chunks, [t('group')])).toEqual({ key: 'content-2', text: 'New x' });
    });

    it('ignores text still streaming in (nothing ran after it)', () => {
        expect(getLatestProgressNote([c('content-0', '<p>Old</p>'), t('a'), c('content-2', '<p>Answer</p>')], [])).toBeNull();
    });

    it('ignores a note that is already the last block on screen', () => {
        const chunks = [c('content-0', '<p>Note</p>'), t('a')];
        expect(getLatestProgressNote(chunks, [t('g'), c('content-0', '<p>Note</p>')])).toBeNull();
    });

    it('skips notes inside a sub-agent task', () => {
        const chunks = [c('content-0', '<p>Top</p>'), t('task'), c('content-2', '<p>Inner</p>', 'task'), t('b')];
        expect(getLatestProgressNote(chunks, [])?.text).toBe('Top');
    });

    it('ignores the whole-content fallback of a turn without timeline text', () => {
        expect(getLatestProgressNote([c('content-fallback', '<p>All of it</p>'), t('a')], [t('a')])).toBeNull();
    });

    it('returns null with no notes', () => {
        expect(getLatestProgressNote([t('a')], [])).toBeNull();
    });

    it('flattens HTML to one line of text', () => {
        expect(progressNoteText('<p>Likely cause found:\n<strong>Stop</strong> leaves a &lt;cancelled&gt; mark</p>'))
            .toBe('Likely cause found: Stop leaves a <cancelled> mark');
    });
});

describe('streaming indicator shows the latest progress note', () => {
    for (const [provider, step] of Object.entries(providers)) {
        for (const level of [0, 1, 2, 3] as const) {
            it(`${provider}, compactness ${level}: shows the newest note, replaces it, clears on completion`, () => {
                displaySettings.toolCompactness = level;
                const first = [note('Checking the stop path.'), ...step('a'), ...step('b')];
                const { container, rerender } = render(<ConversationTurnBubble turn={streamingTurn(first)} provider={provider} />);
                // Whisper already shows a lone note as the tail under the row, so the line stays bare.
                expect(indicator(container)!.textContent).toBe(level === 3 ? 'Responding…' : 'Checking the stop path.');
                expect(container.textContent).toContain('Checking the stop path.');

                const second = [...first, note('Likely cause found: Stop leaves a cancelled mark'), ...step('c'), ...step('d', false)];
                rerender(<ConversationTurnBubble turn={streamingTurn(second)} provider={provider} />);
                const line = container.querySelector('[data-testid="streaming-progress-note"]')!;
                expect(line.textContent).toBe('Likely cause found: Stop leaves a cancelled mark');
                expect(line.className).toContain('line-clamp-2');
                expect(indicator(container)!.textContent).not.toContain('Responding');
                expect(container.querySelectorAll('[data-testid="streaming-progress-note"]')).toHaveLength(1);

                const finished = [...second.slice(0, -1), ...step('d'), note('Fixed it. The stop path now clears the mark.')];
                rerender(<ConversationTurnBubble turn={streamingTurn(finished, { streaming: false })} provider={provider} />);
                expect(indicator(container)).toBeNull();
                expect(container.querySelector('[data-testid="streaming-progress-note"]')).toBeNull();
                expect(container.textContent).toContain('Fixed it. The stop path now clears the mark.');
            });
        }
    }

    it('shows bare "Responding…" before any note and while the answer text streams in', () => {
        const { container, rerender } = render(<ConversationTurnBubble turn={streamingTurn([...providers.claude('a', false)])} />);
        expect(indicator(container)!.textContent).toBe('Responding…');
        rerender(<ConversationTurnBubble turn={streamingTurn([...providers.claude('a'), note('Here is the answer')])} />);
        expect(indicator(container)!.textContent).toBe('Responding…');
    });

    it('does not repeat a note already shown as the visible Whisper tail', () => {
        displaySettings.groupSingleLineMessages = false;
        const { container } = render(<ConversationTurnBubble turn={streamingTurn([...providers.copilot('a'), note('Visible note'), ...providers.copilot('b', false)])} />);
        // Whisper keeps the newest note visible under the row; the indicator stays bare.
        expect(container.textContent).toContain('Visible note');
        expect(indicator(container)!.textContent).toBe('Responding…');
    });

    it('renders through ConversationArea, the path shared by the thread panel, project chat and ordinary chats', () => {
        const turns: ClientConversationTurn[] = [
            { role: 'user', content: 'Fix stop', timestamp: T, turnIndex: 0, timeline: [] },
            { ...streamingTurn([note('Reading the queue code.'), ...providers.codex('a'), note('Likely cause found'), ...providers.codex('b'), ...providers.codex('c', false)]), turnIndex: 1 },
        ];
        for (const variant of ['inline', 'floating'] as const) {
            const { container, unmount } = render(
                <ConversationArea
                    loading={false}
                    error={null}
                    turns={turns}
                    pendingQueue={[]}
                    isScrolledUp={false}
                    scrollRef={createRef<HTMLDivElement>()}
                    onScrollToBottom={() => {}}
                    isPending={false}
                    task={{ status: 'running' }}
                    fullTask={null}
                    onCancel={() => {}}
                    onMoveToTop={() => {}}
                    variant={variant}
                    taskId="task-1"
                    inputRef={{ current: { focus: () => {} } }}
                />,
            );
            expect(container.querySelector('[data-testid="streaming-progress-note"]')!.textContent).toBe('Likely cause found');
            unmount();
        }
    });
});
