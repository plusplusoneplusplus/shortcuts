/**
 * @vitest-environment jsdom
 *
 * The canvas panel's presentational pieces, driven directly by props: banners,
 * selection toolbar, comments panel, and the body renderer's branch precedence.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('../../../../src/react/features/repo-detail/explorer/MonacoFileEditor', () => ({
    getMonacoLanguage: () => 'plaintext',
    MonacoFileEditor: ({ value }: { value: string }) => <textarea data-testid="mock-monaco" defaultValue={value} />,
}));


vi.mock('../../../../src/react/features/canvas/KustoView', () => ({
    KustoView: ({ readOnly, canvas }: { readOnly: boolean; canvas: { revision: string } }) => (
        <div data-testid="mock-kusto-view" data-readonly={String(readOnly)} data-revision={canvas.revision} />
    ),
}));

import { CanvasPanelBanners } from '../../../../src/react/features/canvas/components/CanvasPanelBanners';
import { CanvasSelectionToolbar } from '../../../../src/react/features/canvas/components/CanvasSelectionToolbar';
import { CanvasCommentsPanel } from '../../../../src/react/features/canvas/components/CanvasCommentsPanel';
import { CanvasBodyRenderer } from '../../../../src/react/features/canvas/components/CanvasBodyRenderer';
import { canvasKind } from '../../../../src/react/features/canvas/canvas-panel-model';
import { recordDoc } from '../../../helpers/canvas-rpc';

function makeCanvas(overrides: Record<string, unknown> = {}) {
    return recordDoc({
        id: 'doc-abc123', workspaceId: 'ws-1', title: 'My Plan', type: 'markdown', revision: 3,
        createdAt: '2026-06-12T00:00:00.000Z', updatedAt: '2026-06-12T00:00:00.000Z',
        lastEditor: 'ai', content: '# Plan body', ...overrides,
    } as any);
}

const NO_BANNERS = {
    canvas: makeCanvas(), viewingVersion: null, dirty: false, restoring: false,
    onRestore: () => {}, onBackToLatest: () => {},
    saveState: 'idle' as const, remoteUpdatePending: false, onLoadLatest: () => {},
};

describe('CanvasPanelBanners', () => {
    it('renders nothing in the resting state', () => {
        const { container } = render(<CanvasPanelBanners {...NO_BANNERS} />);
        expect(container.textContent).toBe('');
    });

    it('names the browsed revision, its editor, and offers restore', () => {
        const onRestore = vi.fn();
        render(<CanvasPanelBanners
            {...NO_BANNERS}
            viewingVersion={recordDoc({ id: 'doc-abc123', revision: 1, lastEditor: 'ai', content: 'old' })}
            onRestore={onRestore}
        />);

        expect(screen.getByTestId('canvas-panel-history-banner').textContent).toContain('Viewing rev 1 of 3 (AI, read-only)');
        fireEvent.click(screen.getByTestId('canvas-panel-restore'));
        expect(onRestore).toHaveBeenCalled();
    });

    it('blocks restore while there are unsaved edits, and explains why', () => {
        render(<CanvasPanelBanners
            {...NO_BANNERS}
            viewingVersion={recordDoc({ id: 'doc-abc123', revision: 1, lastEditor: 'user', content: 'old' })}
            dirty
        />);

        const restore = screen.getByTestId('canvas-panel-restore') as HTMLButtonElement;
        expect(restore.disabled).toBe(true);
        expect(restore.title).toContain('unsaved edits');
    });

    it('shows the conflict banner alone, never alongside the remote-update banner', () => {
        render(<CanvasPanelBanners {...NO_BANNERS} saveState="conflict" remoteUpdatePending />);

        expect(screen.getByTestId('canvas-panel-conflict-banner')).toBeTruthy();
        expect(screen.queryByTestId('canvas-panel-remote-update-banner')).toBeNull();
    });

    it('offers "load latest" from the remote-update banner', () => {
        const onLoadLatest = vi.fn();
        render(<CanvasPanelBanners {...NO_BANNERS} remoteUpdatePending onLoadLatest={onLoadLatest} />);

        fireEvent.click(screen.getByTestId('canvas-panel-remote-update-banner').querySelector('button')!);
        expect(onLoadLatest).toHaveBeenCalled();
    });
});

const NO_SELECTION = {
    selection: null, visible: true, onStartComment: () => {},
    commentAnchor: null, commentDraft: '', onCommentDraftChange: () => {},
    onSubmitComment: () => {}, onCancelComment: () => {},
};

describe('CanvasSelectionToolbar', () => {
    it('stays hidden while browsing history, even with a live selection', () => {
        render(<CanvasSelectionToolbar {...NO_SELECTION} selection="some text" visible={false} />);
        expect(screen.queryByTestId('canvas-panel-selection-bar')).toBeNull();
    });

    it('hides Ask AI when the host has no composer to prefill', () => {
        render(<CanvasSelectionToolbar {...NO_SELECTION} selection="some text" />);
        expect(screen.queryByTestId('canvas-panel-ask-ai')).toBeNull();
        expect(screen.getByTestId('canvas-panel-add-comment')).toBeTruthy();
    });

    it('floats both overlays absolutely so toggling them never shifts the text underneath', () => {
        render(<CanvasSelectionToolbar {...NO_SELECTION} selection="some text" commentAnchor="anchor" />);
        expect(screen.getByTestId('canvas-panel-selection-bar').className).toContain('absolute');
        expect(screen.getByTestId('canvas-panel-comment-compose').className).toContain('absolute');
    });

    it('uses only the shared floating pill for Markdown selection actions', () => {
        const attach = vi.fn();
        const comment = vi.fn();
        const props = { ...NO_SELECTION, floating: true, selection: 'selected text', position: { left: 10, top: 50, maxWidth: 140 }, onAskAi: attach, onStartComment: comment };
        const { rerender } = render(<CanvasSelectionToolbar {...props} />);
        const pill = screen.getByRole('group', { name: 'Selection actions' });
        expect(pill.className).toContain('rounded-full');
        expect(screen.queryByTestId('canvas-panel-selection-bar')).toBeNull();
        expect(screen.queryByTestId('canvas-panel-ask-ai')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Attach to chat' }));
        expect(attach).toHaveBeenCalledOnce();
        fireEvent.click(screen.getByRole('button', { name: 'Add comment' }));
        expect(comment).toHaveBeenCalledOnce();
        rerender(<CanvasSelectionToolbar {...props} visible={false} />);
        expect(screen.queryByRole('group')).toBeNull();
        rerender(<CanvasSelectionToolbar {...props} onAskAi={undefined} />);
        expect(screen.queryByRole('button', { name: 'Attach to chat' })).toBeNull();
        expect(screen.getByRole('button', { name: 'Add comment' })).toBeTruthy();
    });

    it('submits the comment on Enter and disables Add for a blank draft', () => {
        const onSubmitComment = vi.fn();
        const { rerender } = render(<CanvasSelectionToolbar
            {...NO_SELECTION} commentAnchor="anchor" commentDraft="   " onSubmitComment={onSubmitComment}
        />);
        expect((screen.getByTestId('canvas-panel-comment-submit') as HTMLButtonElement).disabled).toBe(true);

        rerender(<CanvasSelectionToolbar
            {...NO_SELECTION} commentAnchor="anchor" commentDraft="do this" onSubmitComment={onSubmitComment}
        />);
        fireEvent.keyDown(screen.getByTestId('canvas-panel-comment-input'), { key: 'Enter' });
        expect(onSubmitComment).toHaveBeenCalled();
    });
});

function comment(id: string, overrides: Record<string, unknown> = {}) {
    return { id, selectedText: `anchor-${id}`, comment: `body-${id}`, status: 'open', ...overrides } as any;
}

describe('CanvasCommentsPanel', () => {
    it('renders nothing when there are no comments', () => {
        const { container } = render(<CanvasCommentsPanel comments={[]} openComments={[]} sending={false} onDelete={() => {}} />);
        expect(container.firstChild).toBeNull();
    });

    it('counts all comments but offers to send only the open ones', () => {
        render(<CanvasCommentsPanel
            comments={[comment('c1'), comment('c2', { status: 'sent' })]}
            openComments={[comment('c1')]}
            sending={false}
            onSend={() => {}}
            onDelete={() => {}}
        />);

        expect(screen.getByTestId('canvas-panel-comments').textContent).toContain('Comments (2)');
        expect(screen.getByTestId('canvas-panel-send-comments').textContent).toBe('Send 1 to AI');
    });

    it('hides the send action with no follow-up path or no open comments', () => {
        const { rerender } = render(<CanvasCommentsPanel
            comments={[comment('c1')]} openComments={[comment('c1')]} sending={false} onDelete={() => {}}
        />);
        expect(screen.queryByTestId('canvas-panel-send-comments')).toBeNull();

        rerender(<CanvasCommentsPanel
            comments={[comment('c1', { status: 'sent' })]} openComments={[]} sending={false} onSend={() => {}} onDelete={() => {}}
        />);
        expect(screen.queryByTestId('canvas-panel-send-comments')).toBeNull();
    });

    it('disables the send action while a batch is in flight', () => {
        render(<CanvasCommentsPanel
            comments={[comment('c1')]} openComments={[comment('c1')]} sending onSend={() => {}} onDelete={() => {}}
        />);
        const button = screen.getByTestId('canvas-panel-send-comments') as HTMLButtonElement;
        expect(button.disabled).toBe(true);
        expect(button.textContent).toBe('Sending…');
    });

    it('deletes by id after confirming', () => {
        const onDelete = vi.fn();
        render(<CanvasCommentsPanel comments={[comment('c1')]} openComments={[comment('c1')]} sending={false} onDelete={onDelete} onUpdate={() => {}} onReply={() => {}} />);
        fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
        expect(onDelete).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText('Confirm'));
        expect(onDelete).toHaveBeenCalledWith('c1');
    });

    it('shows each comment on the shared comment card with a status dot', () => {
        render(<CanvasCommentsPanel comments={[comment('c1', { status: 'sent' })]} openComments={[]} sending={false} onDelete={() => {}} />);
        expect(screen.getByTestId('comment-card-c1')).toBeTruthy();
        expect(screen.getByTestId('comment-status-dot').getAttribute('title')).toBe('Sent to chat');
    });

    it('resolves, reopens, edits and replies through the update and reply callbacks', () => {
        const onUpdate = vi.fn();
        const onReply = vi.fn();
        const { rerender } = render(<CanvasCommentsPanel
            comments={[comment('c1')]} openComments={[comment('c1')]} sending={false} onDelete={() => {}} onUpdate={onUpdate} onReply={onReply}
        />);
        fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
        expect(onUpdate).toHaveBeenCalledWith('c1', { status: 'resolved' });

        fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
        fireEvent.change(screen.getByTestId('comment-edit-textarea'), { target: { value: 'tighter' } });
        fireEvent.click(screen.getByText('Save'));
        expect(onUpdate).toHaveBeenCalledWith('c1', { comment: 'tighter' });

        const input = screen.getByTestId('comment-reply-input-c1');
        fireEvent.change(input, { target: { value: 'ok' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onReply).toHaveBeenCalledWith('c1', 'ok');

        rerender(<CanvasCommentsPanel
            comments={[comment('c1', { status: 'resolved' })]} openComments={[]} sending={false} onDelete={() => {}} onUpdate={onUpdate} onReply={onReply}
        />);
        fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
        expect(onUpdate).toHaveBeenCalledWith('c1', { status: 'open' });
    });
});

describe('CanvasBodyRenderer', () => {
    function renderBody(overrides: Record<string, unknown> = {}) {
        const canvas = (overrides.canvas as any) ?? makeCanvas();
        const displayedContent = (overrides.displayedContent as string) ?? canvas?.content ?? '';
        return render(<CanvasBodyRenderer
            workspaceId="ws-1"
            canvasId="doc-abc123"
            loading={false}
            loadError={null}
            canvas={canvas}
            kind={canvasKind(canvas, displayedContent)}
            viewingVersion={null}
            viewingRevision={3}
            displayedContent={displayedContent}
            mode="preview"
            draft={displayedContent}
            onDraftChange={() => {}}
            onCanvasSaved={() => {}}
            onSelectionChange={() => {}}
            onImageMenu={() => {}}
            notify={() => {}}
            {...overrides as any}
        />);
    }

    it('shows the loading and error states ahead of every render branch', () => {
        const { unmount } = renderBody({ loading: true });
        expect(screen.getByText('Loading canvas…')).toBeTruthy();
        unmount();

        renderBody({ loadError: 'Failed to load canvas' });
        expect(screen.getByTestId('canvas-panel-error').textContent).toBe('Failed to load canvas');
    });

    it('renders an empty markdown canvas with a placeholder instead of a blank pane', () => {
        renderBody({ canvas: makeCanvas({ content: '   ' }) });
        expect(screen.getByTestId('canvas-panel-preview').textContent).toBe('Empty canvas.');
    });

    it('keeps a kusto canvas on its own view — and read-only in a history revision', () => {
        const canvas = makeCanvas({ type: 'kusto', content: '{}' });
        const { unmount } = renderBody({ canvas });
        expect(screen.getByTestId('mock-kusto-view').getAttribute('data-readonly')).toBe('false');
        unmount();

        renderBody({
            canvas,
            viewingVersion: recordDoc({ id: 'doc-abc123', revision: 1, lastEditor: 'ai', content: '{"old":true}' }),
            displayedContent: '{"old":true}',
            // Even asking for edit mode must not escape the kusto view.
            mode: 'edit',
        });
        const view = screen.getByTestId('mock-kusto-view');
        expect(view.getAttribute('data-readonly')).toBe('true');
        expect(view.getAttribute('data-revision')).toBe('1');
    });

    it('never reaches an editor while browsing history', () => {
        renderBody({
            canvas: makeCanvas({ type: 'code', language: 'python', content: 'x = 2' }),
            viewingVersion: recordDoc({ id: 'doc-abc123', revision: 1, lastEditor: 'user', content: 'x = 1' }),
            displayedContent: 'x = 1',
            mode: 'edit',
        });

        expect(screen.queryByTestId('mock-monaco')).toBeNull();
        expect(screen.queryByTestId('canvas-panel-editor')).toBeNull();
        expect(screen.getByTestId('canvas-panel-preview').textContent).toContain('x = 1');
    });

    it('reports the edited text through onDraftChange for both editors', () => {
        const onDraftChange = vi.fn();
        renderBody({ mode: 'edit', onDraftChange });

        fireEvent.change(screen.getByTestId('canvas-panel-editor'), { target: { value: '# Typed' } });
        expect(onDraftChange).toHaveBeenCalledWith('# Typed');
    });

    it('reports a textarea selection, and clears it when the selection collapses', () => {
        const onSelectionChange = vi.fn();
        renderBody({ mode: 'edit', onSelectionChange, canvas: makeCanvas({ content: 'hello world' }), displayedContent: 'hello world' });

        const editor = screen.getByTestId('canvas-panel-editor') as HTMLTextAreaElement;
        editor.setSelectionRange(0, 5);
        fireEvent.select(editor);
        expect(onSelectionChange).toHaveBeenLastCalledWith('hello');

        editor.setSelectionRange(5, 5);
        fireEvent.select(editor);
        expect(onSelectionChange).toHaveBeenLastCalledWith(null);
    });
});
