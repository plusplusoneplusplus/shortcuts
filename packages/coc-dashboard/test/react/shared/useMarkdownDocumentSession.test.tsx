/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { MarkdownDocumentIO } from '../../../src/react/shared/markdown-document/MarkdownDocumentIO';
import { useMarkdownDocumentSession } from '../../../src/react/shared/markdown-document/useMarkdownDocumentSession';
import { resolveMarkdownReviewSelection } from '../../../src/react/shared/markdown-document/markdownReviewSelection';
import { renderMarkdown } from '../../../src/shared/markdown/renderMarkdown';

function createIo(content = '# Initial', mtime = 7): MarkdownDocumentIO {
    return {
        loadContent: vi.fn(async (_workspaceId: string, path: string) => ({ content, path, mtime })),
        saveContent: vi.fn(async (_workspaceId: string, path: string, _markdown: string) => ({
            path,
            updated: true,
            mtime: mtime + 1,
        })),
        uploadImage: vi.fn(async () => ({ path: '.attachments/image.png' })),
        imageApiUrl: vi.fn(() => '/image'),
        localImageApiUrl: vi.fn(() => '/local-image'),
    };
}

function Harness({
    io,
    autosaveDebounceMs,
    root,
    onConflict,
}: {
    io: MarkdownDocumentIO;
    autosaveDebounceMs?: number;
    root?: string;
    onConflict?: (error: unknown, markdown: string) => void;
}) {
    const session = useMarkdownDocumentSession({
        workspaceId: 'ws1',
        documentPath: 'doc.md',
        io,
        root,
        autosaveDebounceMs,
        onConflict,
        confirmRefreshMessage: 'Discard edits?',
    });

    return (
        <div>
            <div data-testid="content">{session.content}</div>
            <div data-testid="save-state">{session.saveState}</div>
            <div data-testid="dirty">{String(session.dirty)}</div>
            <div data-testid="conflict">{session.conflictContent ?? ''}</div>
            <button onClick={() => session.queueSave('# Queued')}>Queue</button>
            <button onClick={() => session.flushSave()}>Flush</button>
            <button onClick={() => session.saveNow('# Manual').catch(() => {})}>Save now</button>
            <button onClick={() => session.refresh()}>Refresh</button>
        </div>
    );
}

describe('useMarkdownDocumentSession', () => {
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it('loads and manually saves through injected markdown document I/O', async () => {
        const io = createIo();
        render(<Harness io={io} />);

        await screen.findByText('# Initial');

        await act(async () => {
            fireEvent.click(screen.getByText('Save now'));
        });

        expect(io.saveContent).toHaveBeenCalledWith('ws1', 'doc.md', '# Manual', 7, undefined);
        expect(screen.getByTestId('content').textContent).toBe('# Manual');
        expect(screen.getByTestId('dirty').textContent).toBe('false');
    });

    it('autosaves queued content with the loaded mtime for future markdown surfaces', async () => {
        const io = createIo('# Initial', 11);
        render(<Harness io={io} autosaveDebounceMs={0} />);

        await screen.findByText('# Initial');

        act(() => {
            fireEvent.click(screen.getByText('Queue'));
        });
        expect(screen.getByTestId('dirty').textContent).toBe('true');

        await waitFor(() => {
            expect(io.saveContent).toHaveBeenCalledWith('ws1', 'doc.md', '# Queued', 11, undefined);
        });
        expect(screen.getByTestId('dirty').textContent).toBe('false');
    });

    it('guards refresh while dirty and reloads only after confirmation', async () => {
        const io = createIo('# Initial', 1);
        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
        render(<Harness io={io} />);

        await screen.findByText('# Initial');
        fireEvent.click(screen.getByText('Queue'));
        fireEvent.click(screen.getByText('Refresh'));

        expect(confirmSpy).toHaveBeenCalledWith('Discard edits?');
        expect(io.loadContent).toHaveBeenCalledTimes(1);

        confirmSpy.mockReturnValue(true);
        fireEvent.click(screen.getByText('Refresh'));

        await waitFor(() => expect(io.loadContent).toHaveBeenCalledTimes(2));
    });

    it('captures conflict content for queued saves without leaking a rejection', async () => {
        const io = createIo('# Initial', 1);
        vi.mocked(io.saveContent).mockRejectedValueOnce(
            Object.assign(new Error('mtime_mismatch'), {
                status: 409,
                currentContent: '# Disk',
            }),
        );
        render(<Harness io={io} autosaveDebounceMs={0} />);

        await screen.findByText('# Initial');
        fireEvent.click(screen.getByText('Queue'));

        await waitFor(() => expect(screen.getByTestId('save-state').textContent).toBe('conflict'));
        expect(screen.getByTestId('conflict').textContent).toBe('# Disk');
    });

    it('keeps conflict state and the pending save context when a manual save conflicts', async () => {
        const io = createIo('# Initial', 3);
        const conflict = Object.assign(new Error('mtime_mismatch'), {
            status: 409,
            currentContent: '# Disk',
        });
        vi.mocked(io.saveContent).mockRejectedValueOnce(conflict);
        const onConflict = vi.fn();
        render(<Harness io={io} root="root-a" onConflict={onConflict} />);

        await screen.findByText('# Initial');
        await act(async () => {
            fireEvent.click(screen.getByText('Save now'));
        });

        await waitFor(() => expect(screen.getByTestId('save-state').textContent).toBe('conflict'));
        expect(screen.getByTestId('conflict').textContent).toBe('# Disk');
        expect(onConflict).toHaveBeenCalledWith(conflict, '# Manual');

        // The kept pending content and context must target the same document.
        await act(async () => {
            fireEvent.click(screen.getByText('Flush'));
        });
        expect(io.saveContent).toHaveBeenLastCalledWith('ws1', 'doc.md', '# Manual', 3, 'root-a');
        expect(screen.getByTestId('save-state').textContent).toBe('saved');
    });
});

describe('markdown review selection helpers', () => {
    it('maps rendered text selections to source coordinates, shifted for fenced code files', () => {
        const container = document.createElement('div');
        container.innerHTML = renderMarkdown('alpha\n\nbeta');
        document.body.appendChild(container);

        const textNode = container.querySelector('p[data-line-start="3"]')!.firstChild!;
        const range = document.createRange();
        range.setStart(textNode, 0);
        range.setEnd(textNode, 4);

        expect(resolveMarkdownReviewSelection('alpha\n\nbeta', container, range, 'beta')).toMatchObject({
            text: 'beta', startLine: 3, startColumn: 1, endLine: 3, endColumn: 5,
        });
        expect(resolveMarkdownReviewSelection('alpha\n\nbeta', container, range, 'beta', 1)).toMatchObject({
            startLine: 2, endLine: 2,
        });
        container.remove();
    });

    it('returns null for a selection outside the rendered document', () => {
        const container = document.createElement('div');
        container.textContent = 'not rendered';
        document.body.appendChild(container);
        const range = document.createRange();
        range.setStart(container.firstChild!, 0);
        range.setEnd(container.firstChild!, 3);
        expect(resolveMarkdownReviewSelection('not rendered', container, range, 'not')).toBeNull();
        container.remove();
    });
});
