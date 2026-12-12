// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, screen, cleanup } from '@testing-library/react';
import { CommentsSidebar } from '../../../src/react/features/notes/editor/CommentsSidebar';
import type { UseCommentsReturn, CommentFilter } from '../../../src/react/features/notes/editor/useComments';
import type { CommentThread } from '../../../src/react/features/notes/noteCommentsApi';

// ── Mock useBreakpoint ─────────────────────────────────────────────────────

vi.mock('../../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({ isMobile: false, isTablet: false, isDesktop: true, breakpoint: 'desktop' }),
}));

// ── Fixtures ───────────────────────────────────────────────────────────────

const THREAD_OPEN: CommentThread = {
    id: 'thread-1',
    anchor: { quotedText: 'highlighted text here', prefix: 'some context before ', suffix: ' some context after' },
    status: 'open',
    comments: [
        { id: 'thread-1', content: 'This needs review', createdAt: '2024-01-15T10:00:00Z' },
        { id: 'c2', content: 'I agree', createdAt: '2024-01-15T10:05:00Z' },
    ],
    createdAt: '2024-01-15T10:00:00Z',
};

const THREAD_RESOLVED: CommentThread = {
    id: 'thread-2',
    anchor: { quotedText: 'another passage', prefix: 'before text ', suffix: ' after text' },
    status: 'resolved',
    comments: [
        { id: 'thread-2', content: 'Fixed the typo', createdAt: '2024-01-14T08:00:00Z' },
    ],
    createdAt: '2024-01-14T08:00:00Z',
};

// ── Helpers ────────────────────────────────────────────────────────────────

function makeMockComments(overrides: Partial<UseCommentsReturn> = {}): UseCommentsReturn {
    return {
        threads: [],
        allThreads: [],
        selectedThreadId: null,
        filter: 'all' as CommentFilter,
        loading: false,
        error: null,
        totalCount: 0,
        openCount: 0,
        resolvedCount: 0,
        setFilter: vi.fn(),
        selectThread: vi.fn(),
        createThread: vi.fn(),
        resolveThread: vi.fn(),
        reopenThread: vi.fn(),
        deleteThread: vi.fn(),
        addComment: vi.fn(),
        editComment: vi.fn(),
        deleteComment: vi.fn(),
        reload: vi.fn(),
        resolveWithAI: vi.fn(),
        resolveWithAILoading: false,
        ...overrides,
    };
}

function renderSidebar(
    comments: UseCommentsReturn = makeMockComments(),
    notePath: string | null = 'Notebook1/Page1',
    selectedThreadId: string | null = null,
) {
    const onThreadSelect = vi.fn();
    return {
        ...render(
            <CommentsSidebar
                workspaceId="ws1"
                notePath={notePath}
                selectedThreadId={selectedThreadId}
                onThreadSelect={onThreadSelect}
                comments={comments}
            />,
        ),
        onThreadSelect,
        comments,
    };
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('CommentsSidebar', () => {
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    describe('loading state', () => {
        it('shows spinner when loading=true', () => {
            renderSidebar(makeMockComments({ loading: true }));

            expect(screen.getByTestId('comments-loading')).toBeInTheDocument();
            expect(screen.getByText('Loading comments…')).toBeInTheDocument();
        });

        it('hides thread list and empty state while loading', () => {
            renderSidebar(makeMockComments({ loading: true }));

            expect(screen.queryByTestId('comments-thread-list')).not.toBeInTheDocument();
            expect(screen.queryByTestId('comments-empty')).not.toBeInTheDocument();
        });
    });

    describe('error state', () => {
        it('shows error message', () => {
            renderSidebar(makeMockComments({ error: 'Network failure' }));

            expect(screen.getByTestId('comments-error')).toBeInTheDocument();
            expect(screen.getByText('Network failure')).toBeInTheDocument();
        });

        it('shows retry button that calls reload on mousedown', () => {
            const comments = makeMockComments({ error: 'Something went wrong' });
            renderSidebar(comments);

            const retryBtn = screen.getByText('Retry');
            fireEvent.mouseDown(retryBtn);
            expect(comments.reload).toHaveBeenCalledTimes(1);
        });
    });

    describe('empty state', () => {
        it('shows empty message when no threads and not loading', () => {
            renderSidebar(makeMockComments({ threads: [], totalCount: 0 }));

            expect(screen.getByTestId('comments-empty')).toBeInTheDocument();
        });

        it('contains "Select text and click 💬" guidance text', () => {
            renderSidebar(makeMockComments());

            expect(screen.getByTestId('comments-empty')).toBeInTheDocument();
            const emptyEl = screen.getByTestId('comments-empty');
            expect(emptyEl.textContent).toContain('Select text and click 💬');
        });
    });

    describe('header', () => {
        it('shows "💬 Comments" title', () => {
            renderSidebar();

            expect(screen.getByText('💬 Comments')).toBeInTheDocument();
        });

        it('shows thread count badge with totalCount', () => {
            renderSidebar(makeMockComments({ totalCount: 5 }));

            const badge = screen.getByTestId('comments-count-badge');
            expect(badge.textContent).toBe('5');
        });

        it('updates badge when count changes via rerender', () => {
            const { rerender } = render(
                <CommentsSidebar
                    workspaceId="ws1"
                    notePath="p"
                    selectedThreadId={null}
                    onThreadSelect={vi.fn()}
                    comments={makeMockComments({ totalCount: 3 })}
                />,
            );

            expect(screen.getByTestId('comments-count-badge').textContent).toBe('3');

            rerender(
                <CommentsSidebar
                    workspaceId="ws1"
                    notePath="p"
                    selectedThreadId={null}
                    onThreadSelect={vi.fn()}
                    comments={makeMockComments({ totalCount: 7 })}
                />,
            );

            expect(screen.getByTestId('comments-count-badge').textContent).toBe('7');
        });
    });

    describe('filter tabs', () => {
        it('renders All, Open, Resolved tabs with counts', () => {
            renderSidebar(makeMockComments({ totalCount: 5, openCount: 3, resolvedCount: 2 }));

            expect(screen.getByTestId('filter-all').textContent).toBe('All (5)');
            expect(screen.getByTestId('filter-open').textContent).toBe('Open (3)');
            expect(screen.getByTestId('filter-resolved').textContent).toBe('Resolved (2)');
        });

        it('highlights active filter tab', () => {
            renderSidebar(makeMockComments({ filter: 'open' }));

            const openTab = screen.getByTestId('filter-open');
            expect(openTab.className).toContain('bg-[#0078d4]');
            expect(openTab.className).toContain('text-white');

            const allTab = screen.getByTestId('filter-all');
            expect(allTab.className).not.toContain('bg-[#0078d4]');
        });

        it('calls setFilter on tab mousedown', () => {
            const comments = makeMockComments();
            renderSidebar(comments);

            fireEvent.mouseDown(screen.getByTestId('filter-resolved'));
            expect(comments.setFilter).toHaveBeenCalledWith('resolved');
        });

        it('uses e.preventDefault() on tab mousedown', () => {
            renderSidebar();

            const tab = screen.getByTestId('filter-all');
            const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
            const prevented = !tab.dispatchEvent(event);
            expect(prevented).toBe(true);
        });
    });

    describe('thread list', () => {
        const OPEN_ONLY = { threads: [THREAD_OPEN], totalCount: 1, openCount: 1 };

        it('renders a shared comment card for each thread', () => {
            renderSidebar(makeMockComments({
                threads: [THREAD_OPEN, THREAD_RESOLVED],
                totalCount: 2,
                openCount: 1,
                resolvedCount: 1,
            }));

            expect(screen.getByTestId('comment-card-thread-1')).toBeInTheDocument();
            expect(screen.getByTestId('comment-card-thread-2')).toBeInTheDocument();
        });

        it('shows the quoted text, first message as the comment and later messages as replies', () => {
            renderSidebar(makeMockComments(OPEN_ONLY));

            const card = screen.getByTestId('comment-card-thread-1');
            expect(card.textContent).toContain('highlighted text here');
            expect(card.textContent).toContain('This needs review');
            expect(screen.getByTestId('comment-reply-c2').textContent).toContain('I agree');
            expect(screen.queryByTestId('comment-reply-thread-1')).not.toBeInTheDocument();
        });

        it('highlights the selected thread', () => {
            renderSidebar(makeMockComments(OPEN_ONLY), 'Notebook1/Page1', 'thread-1');

            expect(screen.getByTestId('comment-card-thread-1').className).toContain('ring-1');
        });

        it('does not highlight unselected threads', () => {
            renderSidebar(makeMockComments(OPEN_ONLY));

            expect(screen.getByTestId('comment-card-thread-1').className).not.toContain('ring-1');
        });

        it('dims resolved threads', () => {
            renderSidebar(makeMockComments({ threads: [THREAD_RESOLVED], totalCount: 1, resolvedCount: 1 }));

            expect(screen.getByTestId('comment-card-thread-2').className).toContain('opacity-70');
        });

        it('calls selectThread and onThreadSelect when a card is clicked', () => {
            const comments = makeMockComments(OPEN_ONLY);
            const { onThreadSelect } = renderSidebar(comments);

            fireEvent.click(screen.getByTestId('comment-card-thread-1'));
            expect(comments.selectThread).toHaveBeenCalledWith('thread-1');
            expect(onThreadSelect).toHaveBeenCalledWith('thread-1');
        });
    });

    describe('thread actions', () => {
        it('resolves an open thread', () => {
            const comments = makeMockComments({ threads: [THREAD_OPEN], totalCount: 1, openCount: 1 });
            renderSidebar(comments);

            fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
            expect(comments.resolveThread).toHaveBeenCalledWith('thread-1');
            expect(comments.selectThread).not.toHaveBeenCalled();
        });

        it('reopens a resolved thread', () => {
            const comments = makeMockComments({ threads: [THREAD_RESOLVED], totalCount: 1, resolvedCount: 1 });
            renderSidebar(comments);

            fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
            expect(comments.reopenThread).toHaveBeenCalledWith('thread-2');
        });

        it('deletes a thread after confirming', () => {
            const comments = makeMockComments({ threads: [THREAD_OPEN], totalCount: 1, openCount: 1 });
            renderSidebar(comments);

            fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
            expect(comments.deleteThread).not.toHaveBeenCalled();
            fireEvent.click(screen.getByText('Confirm'));
            expect(comments.deleteThread).toHaveBeenCalledWith('thread-1');
        });

        it('edits the first message by thread id', () => {
            const comments = makeMockComments({ threads: [THREAD_OPEN], totalCount: 1, openCount: 1 });
            renderSidebar(comments);

            fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
            fireEvent.change(screen.getByTestId('comment-edit-textarea'), { target: { value: 'Edited text' } });
            fireEvent.click(screen.getByText('Save'));
            expect(comments.editComment).toHaveBeenCalledWith('thread-1', 'thread-1', 'Edited text');
        });
    });

    describe('replies', () => {
        it('adds a reply on Enter and clears the input', () => {
            const comments = makeMockComments({ threads: [THREAD_OPEN], totalCount: 1, openCount: 1 });
            renderSidebar(comments);

            const input = screen.getByTestId('comment-reply-input-thread-1') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'My reply' } });
            fireEvent.keyDown(input, { key: 'Enter' });

            expect(comments.addComment).toHaveBeenCalledWith('thread-1', 'My reply');
            expect(input.value).toBe('');
        });

        it('does not submit an empty reply', () => {
            const comments = makeMockComments({ threads: [THREAD_OPEN], totalCount: 1, openCount: 1 });
            renderSidebar(comments);

            fireEvent.keyDown(screen.getByTestId('comment-reply-input-thread-1'), { key: 'Enter' });
            expect(comments.addComment).not.toHaveBeenCalled();
        });

        it('edits a reply on Enter', () => {
            const comments = makeMockComments({ threads: [THREAD_OPEN], totalCount: 1, openCount: 1 });
            renderSidebar(comments);

            fireEvent.click(screen.getByTestId('edit-reply-c2'));
            const input = screen.getByTestId('edit-reply-input-c2');
            fireEvent.change(input, { target: { value: 'Edited reply' } });
            fireEvent.keyDown(input, { key: 'Enter' });

            expect(comments.editComment).toHaveBeenCalledWith('thread-1', 'c2', 'Edited reply');
        });

        it('leaves reply edit mode on Escape without saving', () => {
            const comments = makeMockComments({ threads: [THREAD_OPEN], totalCount: 1, openCount: 1 });
            renderSidebar(comments);

            fireEvent.click(screen.getByTestId('edit-reply-c2'));
            fireEvent.keyDown(screen.getByTestId('edit-reply-input-c2'), { key: 'Escape' });

            expect(screen.queryByTestId('edit-reply-input-c2')).not.toBeInTheDocument();
            expect(comments.editComment).not.toHaveBeenCalled();
        });

        it('deletes a reply', () => {
            const comments = makeMockComments({ threads: [THREAD_OPEN], totalCount: 1, openCount: 1 });
            renderSidebar(comments);

            fireEvent.click(screen.getByTestId('delete-reply-c2'));
            expect(comments.deleteComment).toHaveBeenCalledWith('thread-1', 'c2');
        });
    });

    describe('resolve with AI button', () => {
        it('shows button when onResolveWithAI is provided and openCount > 0', () => {
            const onResolve = vi.fn();
            render(
                <CommentsSidebar
                    workspaceId="ws1"
                    notePath="page.md"
                    selectedThreadId={null}
                    onThreadSelect={vi.fn()}
                    comments={makeMockComments({ openCount: 2, totalCount: 2 })}
                    onResolveWithAI={onResolve}
                />,
            );

            expect(screen.getByTestId('resolve-with-ai-btn')).toBeInTheDocument();
            expect(screen.getByTestId('resolve-with-ai-btn').textContent).toContain('Resolve all with AI');
        });

        it('hides button when openCount === 0', () => {
            const onResolve = vi.fn();
            render(
                <CommentsSidebar
                    workspaceId="ws1"
                    notePath="page.md"
                    selectedThreadId={null}
                    onThreadSelect={vi.fn()}
                    comments={makeMockComments({ openCount: 0, totalCount: 1, resolvedCount: 1 })}
                    onResolveWithAI={onResolve}
                />,
            );

            expect(screen.queryByTestId('resolve-with-ai-btn')).not.toBeInTheDocument();
        });

        it('hides button when onResolveWithAI is not provided', () => {
            render(
                <CommentsSidebar
                    workspaceId="ws1"
                    notePath="page.md"
                    selectedThreadId={null}
                    onThreadSelect={vi.fn()}
                    comments={makeMockComments({ openCount: 3, totalCount: 3 })}
                />,
            );

            expect(screen.queryByTestId('resolve-with-ai-btn')).not.toBeInTheDocument();
        });

        it('calls onResolveWithAI on mousedown', () => {
            const onResolve = vi.fn();
            render(
                <CommentsSidebar
                    workspaceId="ws1"
                    notePath="page.md"
                    selectedThreadId={null}
                    onThreadSelect={vi.fn()}
                    comments={makeMockComments({ openCount: 1, totalCount: 1 })}
                    onResolveWithAI={onResolve}
                />,
            );

            fireEvent.mouseDown(screen.getByTestId('resolve-with-ai-btn'));
            expect(onResolve).toHaveBeenCalledTimes(1);
        });

        it('shows loading state when resolveWithAILoading is true', () => {
            render(
                <CommentsSidebar
                    workspaceId="ws1"
                    notePath="page.md"
                    selectedThreadId={null}
                    onThreadSelect={vi.fn()}
                    comments={makeMockComments({ openCount: 1, totalCount: 1, resolveWithAILoading: true })}
                    onResolveWithAI={vi.fn()}
                />,
            );

            const btn = screen.getByTestId('resolve-with-ai-btn');
            expect(btn.textContent).toContain('Resolving…');
            expect(btn).toBeDisabled();
        });

        it('disables button during loading', () => {
            render(
                <CommentsSidebar
                    workspaceId="ws1"
                    notePath="page.md"
                    selectedThreadId={null}
                    onThreadSelect={vi.fn()}
                    comments={makeMockComments({ openCount: 2, totalCount: 2, resolveWithAILoading: true })}
                    onResolveWithAI={vi.fn()}
                />,
            );

            const btn = screen.getByTestId('resolve-with-ai-btn');
            expect(btn).toBeDisabled();
        });
    });
});
