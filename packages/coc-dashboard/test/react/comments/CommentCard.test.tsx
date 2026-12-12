import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, within, act } from '@testing-library/react';
import { CommentCard } from '../../../src/react/tasks/comments/CommentCard';
import type { TaskComment } from '../../../src/comments/task-comments-types';

function makeComment(overrides: Partial<TaskComment> = {}): TaskComment {
    return {
        id: 'c1',
        taskId: 'task1',
        selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 10 },
        selectedText: 'hello world',
        comment: 'This is a test comment',
        status: 'open',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        author: 'tester',
        category: 'bug',
        ...overrides,
    };
}

const noop = () => {};

describe('CommentCard', () => {
    it('renders selected text quote', () => {
        render(
            <CommentCard
                comment={makeComment()}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        expect(screen.getByText('hello world')).toBeTruthy();
    });

    it('truncates selected text at 120 chars', () => {
        const longText = 'a'.repeat(150);
        render(
            <CommentCard
                comment={makeComment({ selectedText: longText })}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        expect(screen.getByText('a'.repeat(120) + '…')).toBeTruthy();
    });

    it('renders comment body', () => {
        render(
            <CommentCard
                comment={makeComment()}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        expect(screen.getByText('This is a test comment')).toBeTruthy();
    });

    it('shows status dot for open comment', () => {
        const { container } = render(
            <CommentCard
                comment={makeComment({ status: 'open' })}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        expect(container.querySelector('[title="Open"]')).toBeTruthy();
    });

    it('shows status dot for resolved comment', () => {
        const { container } = render(
            <CommentCard
                comment={makeComment({ status: 'resolved' })}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        expect(container.querySelector('[title="Resolved"]')).toBeTruthy();
    });

    it('shows Resolve button for open comment', () => {
        render(
            <CommentCard
                comment={makeComment({ status: 'open' })}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        expect(screen.getByLabelText('Resolve')).toBeTruthy();
    });

    it('shows Reopen button for resolved comment', () => {
        render(
            <CommentCard
                comment={makeComment({ status: 'resolved' })}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        expect(screen.getByLabelText('Reopen')).toBeTruthy();
    });

    it('calls onResolve when Resolve button is clicked', () => {
        const onResolve = vi.fn();
        render(
            <CommentCard
                comment={makeComment({ status: 'open' })}
                onResolve={onResolve} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        fireEvent.click(screen.getByLabelText('Resolve'));
        expect(onResolve).toHaveBeenCalledOnce();
    });

    it('calls onUnresolve when Reopen button is clicked', () => {
        const onUnresolve = vi.fn();
        render(
            <CommentCard
                comment={makeComment({ status: 'resolved' })}
                onResolve={noop} onUnresolve={onUnresolve} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        fireEvent.click(screen.getByLabelText('Reopen'));
        expect(onUnresolve).toHaveBeenCalledOnce();
    });

    it('shows delete confirmation on delete click', () => {
        render(
            <CommentCard
                comment={makeComment()}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        fireEvent.click(screen.getByLabelText('Delete'));
        expect(screen.getByText('Confirm')).toBeTruthy();
    });

    it('calls onDelete on confirm', () => {
        const onDelete = vi.fn();
        render(
            <CommentCard
                comment={makeComment()}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={onDelete} onAskAI={noop} onClick={noop}
            />
        );
        fireEvent.click(screen.getByLabelText('Delete'));
        fireEvent.click(screen.getByText('Confirm'));
        expect(onDelete).toHaveBeenCalledOnce();
    });

    it('hides AI response section when not present', () => {
        render(
            <CommentCard
                comment={makeComment()}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        expect(screen.queryByTestId('ai-response')).toBeNull();
    });

    it('shows AI response when present', () => {
        render(
            <CommentCard
                comment={makeComment({ aiResponse: 'AI says hello' })}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        expect(screen.getByTestId('ai-response')).toBeTruthy();
        expect(screen.getByText('AI says hello')).toBeTruthy();
    });

    it('calls onClick when card is clicked', () => {
        const onClick = vi.fn();
        render(
            <CommentCard
                comment={makeComment()}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={onClick}
            />
        );
        fireEvent.click(screen.getByTestId('comment-card-c1'));
        expect(onClick).toHaveBeenCalledOnce();
    });

    it('renders author name', () => {
        render(
            <CommentCard
                comment={makeComment({ author: 'Alice' })}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        expect(screen.getByText('Alice')).toBeTruthy();
    });

    it('renders Anonymous when no author', () => {
        render(
            <CommentCard
                comment={makeComment({ author: undefined })}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        expect(screen.getByText('Anonymous')).toBeTruthy();
    });

    it('calls onAskAI when Ask AI menu command is clicked', () => {
        const onAskAI = vi.fn();
        render(
            <CommentCard
                comment={makeComment()}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={onAskAI} onClick={noop}
            />
        );
        fireEvent.click(screen.getByTestId('ai-menu-trigger'));
        fireEvent.click(screen.getByTestId('ai-cmd-clarify'));
        expect(onAskAI).toHaveBeenCalledWith('clarify');
    });

    it('opens dropdown on 🤖 click', () => {
        render(
            <CommentCard
                comment={makeComment()}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        fireEvent.click(screen.getByTestId('ai-menu-trigger'));
        expect(screen.getByTestId('ai-command-menu')).toBeTruthy();
    });

    it('Clarify command calls onAskAI("clarify")', () => {
        const onAskAI = vi.fn();
        render(
            <CommentCard
                comment={makeComment()}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={onAskAI} onClick={noop}
            />
        );
        fireEvent.click(screen.getByTestId('ai-menu-trigger'));
        fireEvent.click(screen.getByTestId('ai-cmd-clarify'));
        expect(onAskAI).toHaveBeenCalledWith('clarify');
    });

    it('Go Deeper command calls onAskAI("go-deeper")', () => {
        const onAskAI = vi.fn();
        render(
            <CommentCard
                comment={makeComment()}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={onAskAI} onClick={noop}
            />
        );
        fireEvent.click(screen.getByTestId('ai-menu-trigger'));
        fireEvent.click(screen.getByTestId('ai-cmd-go-deeper'));
        expect(onAskAI).toHaveBeenCalledWith('go-deeper');
    });

    it('Custom… shows input and submits', () => {
        const onAskAI = vi.fn();
        render(
            <CommentCard
                comment={makeComment()}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={onAskAI} onClick={noop}
            />
        );
        fireEvent.click(screen.getByTestId('ai-menu-trigger'));
        fireEvent.click(screen.getByTestId('ai-cmd-custom'));
        const input = screen.getByTestId('ai-custom-input');
        expect(input).toBeTruthy();
        fireEvent.change(input, { target: { value: 'my question' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onAskAI).toHaveBeenCalledWith('custom', 'my question');
    });

    it('renders loading spinner when aiLoading=true', () => {
        render(
            <CommentCard
                comment={makeComment()}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
                aiLoading={true}
            />
        );
        const trigger = screen.getByTestId('ai-menu-trigger');
        expect(trigger).toHaveProperty('disabled', true);
        expect(trigger.querySelector('[aria-label="Loading"]')).toBeTruthy();
    });

    it('renders error banner when aiError is set', () => {
        render(
            <CommentCard
                comment={makeComment()}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
                aiError="Something went wrong"
            />
        );
        const banner = screen.getByTestId('ai-error-banner');
        expect(banner.textContent).toContain('Something went wrong');
    });

    it('error banner dismiss calls onClearAiError', () => {
        const onClearAiError = vi.fn();
        render(
            <CommentCard
                comment={makeComment()}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
                aiError="err"
                onClearAiError={onClearAiError}
            />
        );
        fireEvent.click(screen.getByLabelText('Dismiss error'));
        expect(onClearAiError).toHaveBeenCalledOnce();
    });

    it('renders markdown for aiResponse', () => {
        const { container } = render(
            <CommentCard
                comment={makeComment({ aiResponse: '# Hello\n\nworld' })}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        const response = screen.getByTestId('ai-response');
        expect(response).toBeTruthy();
        // MarkdownView renders with markdown-body class
        expect(response.querySelector('.markdown-body')).toBeTruthy();
    });

    it('expand/collapse toggle for AI response', () => {
        render(
            <CommentCard
                comment={makeComment({ aiResponse: 'Some AI response text' })}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        const response = screen.getByTestId('ai-response');
        // Initially collapsed
        expect(response.querySelector('.line-clamp-3')).toBeTruthy();
        // Expand
        fireEvent.click(screen.getByTestId('ai-response-expand'));
        expect(response.querySelector('.line-clamp-3')).toBeNull();
        // Collapse again
        fireEvent.click(screen.getByTestId('ai-response-expand'));
        expect(response.querySelector('.line-clamp-3')).toBeTruthy();
    });

    it('copy button present when aiResponse is set', () => {
        render(
            <CommentCard
                comment={makeComment({ aiResponse: 'hello' })}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={noop}
            />
        );
        expect(screen.getByTestId('ai-response-copy')).toBeTruthy();
    });

    describe('Fix with AI button', () => {
        it('renders 🔧 button for open comment with onFixWithAI provided', () => {
            render(
                <CommentCard
                    comment={makeComment({ status: 'open' })}
                    onResolve={noop} onUnresolve={noop} onEdit={noop}
                    onDelete={noop} onAskAI={noop} onClick={noop}
                    onFixWithAI={vi.fn()}
                />
            );
            expect(screen.getByTestId('fix-with-ai')).toBeTruthy();
        });

        it('does NOT render 🔧 button for resolved comment', () => {
            render(
                <CommentCard
                    comment={makeComment({ status: 'resolved' })}
                    onResolve={noop} onUnresolve={noop} onEdit={noop}
                    onDelete={noop} onAskAI={noop} onClick={noop}
                    onFixWithAI={vi.fn()}
                />
            );
            expect(screen.queryByTestId('fix-with-ai')).toBeNull();
        });

        it('does NOT render 🔧 button when onFixWithAI is undefined', () => {
            render(
                <CommentCard
                    comment={makeComment({ status: 'open' })}
                    onResolve={noop} onUnresolve={noop} onEdit={noop}
                    onDelete={noop} onAskAI={noop} onClick={noop}
                />
            );
            expect(screen.queryByTestId('fix-with-ai')).toBeNull();
        });

        it('clicking 🔧 button calls onFixWithAI', () => {
            const onFixWithAI = vi.fn();
            render(
                <CommentCard
                    comment={makeComment({ status: 'open' })}
                    onResolve={noop} onUnresolve={noop} onEdit={noop}
                    onDelete={noop} onAskAI={noop} onClick={noop}
                    onFixWithAI={onFixWithAI}
                />
            );
            fireEvent.click(screen.getByLabelText('Fix with AI'));
            expect(onFixWithAI).toHaveBeenCalledOnce();
        });
    });

    describe('Disabled states (in-flight)', () => {
        it('disables Resolve button when isResolving=true', () => {
            render(
                <CommentCard
                    comment={makeComment({ status: 'open' })}
                    onResolve={noop} onUnresolve={noop} onEdit={noop}
                    onDelete={noop} onAskAI={noop} onClick={noop}
                    isResolving={true}
                />
            );
            expect(screen.getByLabelText('Resolve')).toHaveProperty('disabled', true);
        });

        it('disables Reopen button when isResolving=true', () => {
            render(
                <CommentCard
                    comment={makeComment({ status: 'resolved' })}
                    onResolve={noop} onUnresolve={noop} onEdit={noop}
                    onDelete={noop} onAskAI={noop} onClick={noop}
                    isResolving={true}
                />
            );
            expect(screen.getByLabelText('Reopen')).toHaveProperty('disabled', true);
        });

        it('disables Delete button when isDeleting=true', () => {
            render(
                <CommentCard
                    comment={makeComment()}
                    onResolve={noop} onUnresolve={noop} onEdit={noop}
                    onDelete={noop} onAskAI={noop} onClick={noop}
                    isDeleting={true}
                />
            );
            expect(screen.getByLabelText('Delete')).toHaveProperty('disabled', true);
        });

        it('disables Confirm delete button when isDeleting=true', () => {
            const { rerender } = render(
                <CommentCard
                    comment={makeComment()}
                    onResolve={noop} onUnresolve={noop} onEdit={noop}
                    onDelete={noop} onAskAI={noop} onClick={noop}
                    isDeleting={false}
                />
            );
            // Open confirm dialog first while not deleting
            fireEvent.click(screen.getByLabelText('Delete'));
            expect(screen.getByText('Confirm')).toBeTruthy();
            // Re-render with isDeleting=true (simulates request starting)
            rerender(
                <CommentCard
                    comment={makeComment()}
                    onResolve={noop} onUnresolve={noop} onEdit={noop}
                    onDelete={noop} onAskAI={noop} onClick={noop}
                    isDeleting={true}
                />
            );
            expect(screen.getByText('Confirm')).toHaveProperty('disabled', true);
        });

        it('does not disable buttons when isResolving/isDeleting are false', () => {
            render(
                <CommentCard
                    comment={makeComment({ status: 'open' })}
                    onResolve={noop} onUnresolve={noop} onEdit={noop}
                    onDelete={noop} onAskAI={noop} onClick={noop}
                    isResolving={false}
                    isDeleting={false}
                />
            );
            expect(screen.getByLabelText('Resolve')).toHaveProperty('disabled', false);
            expect(screen.getByLabelText('Delete')).toHaveProperty('disabled', false);
        });
    });
});

describe('CommentCard — copy resolve prompt', () => {
    const renderCard = (getResolvePrompt?: () => string) => render(
        <CommentCard
            comment={makeComment()}
            onResolve={noop} onUnresolve={noop} onEdit={noop}
            onDelete={noop} onAskAI={noop} onClick={noop}
            getResolvePrompt={getResolvePrompt}
        />
    );

    afterEach(() => { vi.unstubAllGlobals(); });

    it('hides the action when no prompt builder is given', () => {
        renderCard();
        expect(screen.queryByTestId('comment-copy-prompt')).toBeNull();
    });

    it('is a labelled button and copies the prompt with success feedback', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal('navigator', { clipboard: { writeText } });
        const onClick = vi.fn();
        render(
            <CommentCard
                comment={makeComment()}
                onResolve={noop} onUnresolve={noop} onEdit={noop}
                onDelete={noop} onAskAI={noop} onClick={onClick}
                getResolvePrompt={() => 'the prompt'}
            />
        );
        const button = screen.getByRole('button', { name: 'Copy resolve prompt' });
        expect(button.getAttribute('title')).toBe('Copy resolve prompt');
        await act(async () => { fireEvent.click(button); });
        expect(writeText).toHaveBeenCalledWith('the prompt');
        expect(screen.getByRole('status').textContent).toBe('Prompt copied');
        expect(onClick).not.toHaveBeenCalled();
    });

    it('reports a clipboard failure', async () => {
        vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
        renderCard(() => 'the prompt');
        await act(async () => { fireEvent.click(screen.getByTestId('comment-copy-prompt')); });
        expect(screen.getByRole('status').textContent).toBe('Copy failed');
    });
});

describe('CommentCard — send resolve prompt to current chat', () => {
    const renderCard = (props: { getResolvePrompt?: () => string; onSendResolvePrompt?: (p: string) => void; onClick?: () => void }) => render(
        <CommentCard
            comment={makeComment()}
            onResolve={noop} onUnresolve={noop} onEdit={noop}
            onDelete={noop} onAskAI={noop} onClick={props.onClick ?? noop}
            getResolvePrompt={props.getResolvePrompt}
            onSendResolvePrompt={props.onSendResolvePrompt}
        />
    );

    it('hides the action when no prompt builder is given', () => {
        renderCard({ onSendResolvePrompt: vi.fn() });
        expect(screen.queryByTestId('comment-send-prompt')).toBeNull();
    });

    it('hands the prompt to the current chat without touching the card', () => {
        const onSend = vi.fn();
        const onClick = vi.fn();
        renderCard({ getResolvePrompt: () => 'the prompt', onSendResolvePrompt: onSend, onClick });
        const button = screen.getByRole('button', { name: 'Send to current chat' }) as HTMLButtonElement;
        expect(button.disabled).toBe(false);
        expect(button.getAttribute('title')).toBe('Send to current chat');
        fireEvent.click(button);
        expect(onSend).toHaveBeenCalledWith('the prompt');
        expect(onClick).not.toHaveBeenCalled();
    });

    it('is disabled with an explanatory tooltip when no chat is available', () => {
        renderCard({ getResolvePrompt: () => 'the prompt' });
        const button = screen.getByRole('button', { name: 'Send to current chat' }) as HTMLButtonElement;
        expect(button.disabled).toBe(true);
        expect(button.getAttribute('title')).toBe('Send to current chat (no chat open)');
        expect((screen.getByRole('button', { name: 'Copy resolve prompt' }) as HTMLButtonElement).disabled).toBe(false);
    });
});

describe('CommentCard — shared card options', () => {
    const generic = {
        id: 'g1',
        selectedText: 'quoted',
        comment: 'generic comment',
        status: 'open',
        createdAt: new Date().toISOString(),
        replies: [{ id: 'r1', author: 'You', text: 'first reply', createdAt: new Date().toISOString() }],
    };

    it('hides actions whose callbacks are not given', () => {
        render(<CommentCard comment={generic} onDelete={noop} onClick={noop} />);
        expect(screen.queryByRole('button', { name: 'Resolve' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
        expect(screen.queryByTestId('comment-reply-input-g1')).toBeNull();
        expect(screen.queryByTestId('edit-reply-r1')).toBeNull();
        expect(screen.getByRole('button', { name: 'Delete' })).toBeTruthy();
    });

    it('marks the selected card', () => {
        const { rerender } = render(<CommentCard comment={generic} onDelete={noop} onClick={noop} />);
        expect(screen.getByTestId('comment-card-g1').className).not.toContain('ring-1');
        rerender(<CommentCard comment={generic} selected onDelete={noop} onClick={noop} />);
        expect(screen.getByTestId('comment-card-g1').className).toContain('ring-1');
    });

    it('shows a sent status dot', () => {
        render(<CommentCard comment={{ ...generic, status: 'sent' }} onDelete={noop} onClick={noop} />);
        expect(screen.getByTestId('comment-status-dot').getAttribute('title')).toBe('Sent to chat');
    });

    it('sends a trimmed reply on Enter without selecting the card', () => {
        const onReply = vi.fn();
        const onClick = vi.fn();
        render(<CommentCard comment={generic} onDelete={noop} onClick={onClick} onReply={onReply} />);
        const input = screen.getByTestId('comment-reply-input-g1') as HTMLInputElement;
        fireEvent.click(input);
        fireEvent.change(input, { target: { value: '  thanks  ' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onReply).toHaveBeenCalledWith('thanks');
        expect(input.value).toBe('');
        expect(onClick).not.toHaveBeenCalled();
    });

    it('edits and deletes replies by id', () => {
        const onEditReply = vi.fn();
        const onDeleteReply = vi.fn();
        render(<CommentCard comment={generic} onDelete={noop} onClick={noop} onEditReply={onEditReply} onDeleteReply={onDeleteReply} />);

        fireEvent.click(screen.getByTestId('edit-reply-r1'));
        const input = screen.getByTestId('edit-reply-input-r1');
        fireEvent.change(input, { target: { value: 'changed' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onEditReply).toHaveBeenCalledWith('r1', 'changed');

        fireEvent.click(screen.getByTestId('delete-reply-r1'));
        expect(onDeleteReply).toHaveBeenCalledWith('r1');
    });

    it('does not save an unchanged reply edit', () => {
        const onEditReply = vi.fn();
        render(<CommentCard comment={generic} onDelete={noop} onClick={noop} onEditReply={onEditReply} />);
        fireEvent.click(screen.getByTestId('edit-reply-r1'));
        fireEvent.keyDown(screen.getByTestId('edit-reply-input-r1'), { key: 'Enter' });
        expect(onEditReply).not.toHaveBeenCalled();
    });
});
