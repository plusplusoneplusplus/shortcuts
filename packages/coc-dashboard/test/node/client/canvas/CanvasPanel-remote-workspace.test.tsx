/**
 * @vitest-environment jsdom
 *
 * Clone routing (AC-07): for a REMOTE workspace every canvas call the panel
 * makes must go to the workspace-owning server, not the local SPA client.
 *
 * The extraction into kernels is exactly where this can silently regress — a
 * hook that reached for the default client would still pass every same-origin
 * test — so each kernel's surface (load, autosave, versions, comments,
 * save-to-Notes, Kusto creation) is asserted against the remote client here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';

const mocks = vi.hoisted(() => {
    const remote = {
        get: vi.fn(), save: vi.fn(), run: vi.fn(), list: vi.fn(), create: vi.fn(),
        listVersions: vi.fn(), getVersion: vi.fn(),
        listComments: vi.fn(), addComment: vi.fn(), setCommentStatus: vi.fn(), deleteComment: vi.fn(),
        notesSaveContent: vi.fn(), sendMessage: vi.fn(),
    };
    // Every local method throws: touching the default client is a test failure,
    // not a silent fallback.
    const localFail = (name: string) => vi.fn(() => { throw new Error(`local client used for ${name}`); });
    return {
        remote,
        local: {
            get: localFail('get'), save: localFail('save'), run: localFail('run'), list: localFail('list'), create: localFail('create'),
            listVersions: localFail('listVersions'), getVersion: localFail('getVersion'),
            listComments: localFail('listComments'), addComment: localFail('addComment'),
            setCommentStatus: localFail('setCommentStatus'), deleteComment: localFail('deleteComment'),
            notesSaveContent: localFail('notes.saveContent'), sendMessage: localFail('sendMessage'),
        },
    };
});

// Records go over FileService: each client's RPCs reach that side's mocks.
const recordsOf = (m: Record<string, (...args: any[]) => any>) => ({
    getFile: (req: unknown) => m.get(req), updateFile: (req: unknown) => m.save(req), runCanvas: (req: unknown) => m.run(req),
    listFiles: (req: unknown) => m.list(req), createFile: (req: unknown) => m.create(req),
    listVersions: (req: unknown) => m.listVersions(req), getVersion: (req: unknown) => m.getVersion(req),
});

vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => recordsClient(recordsOf(mocks.local), {
        comments: { list: mocks.local.listComments, create: mocks.local.addComment, update: mocks.local.setCommentStatus, delete: mocks.local.deleteComment },
        notes: { saveContent: mocks.local.notesSaveContent },
        processes: { sendMessage: mocks.local.sendMessage },
    }),
    getCocClientFor: () => recordsClient(recordsOf(mocks.remote), {
        comments: { list: mocks.remote.listComments, create: mocks.remote.addComment, update: mocks.remote.setCommentStatus, delete: mocks.remote.deleteComment },
        notes: { saveContent: mocks.remote.notesSaveContent },
        processes: { sendMessage: mocks.remote.sendMessage },
    }),
}));

vi.mock('../../../../src/react/features/repo-detail/explorer/MonacoFileEditor', () => ({
    getMonacoLanguage: () => 'plaintext',
    MonacoFileEditor: () => <textarea data-testid="mock-monaco" />,
}));

vi.mock('../../../../src/react/utils/config', async (importOriginal) => ({
    ...(await importOriginal() as Record<string, unknown>),
    isKustoEnabled: () => true,
}));

import { CanvasPanel } from '../../../../src/react/features/canvas/CanvasPanel';
import { registerCloneBaseUrls, resetCloneRegistryForTests } from '../../../../src/react/repos/cloneRegistry';
import { recordRequest, recordsClient } from '../../../helpers/canvas-rpc';

// Comments: the CommentsApi fake on the client each call was made through.
vi.mock('../../../../src/react/api/comments', () => ({ commentsApi: (client: { comments: unknown }) => client.comments }));

function makeCanvas(overrides: Record<string, unknown> = {}) {
    return {
        id: 'doc-abc123', workspaceId: 'ws-remote', title: 'Remote Plan', type: 'markdown', revision: 2,
        createdAt: '2026-06-12T00:00:00.000Z', updatedAt: '2026-06-12T00:00:00.000Z',
        processId: 'proc-1', lastEditor: 'ai', content: '# Remote body', ...overrides,
    } as any;
}

describe('CanvasPanel on a remote workspace', () => {
    const originalRangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
    beforeEach(() => {
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
            if (this.hasAttribute('data-narrow')) return new DOMRect(0, 0, 800, 40); // the header sees a wide panel
            return this.getAttribute('role') === 'group' ? new DOMRect(0, 0, 230, 28) : new DOMRect(0, 0, 300, 240);
        });
        Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [new DOMRect(40, 50, 35, 16)] });
        vi.useFakeTimers({ shouldAdvanceTime: true });
        registerCloneBaseUrls([{ workspaceId: 'ws-remote', baseUrl: 'http://remote.example' }]);
        mocks.remote.get.mockReset().mockResolvedValue(makeCanvas());
        mocks.remote.run.mockReset();
        mocks.remote.sendMessage.mockReset().mockResolvedValue(undefined);
        mocks.remote.save.mockReset().mockResolvedValue(makeCanvas({ revision: 3 }));
        mocks.remote.list.mockReset().mockResolvedValue([]);
        mocks.remote.create.mockReset().mockResolvedValue(makeCanvas({ id: 'doc-new', type: 'kusto' }));
        mocks.remote.listVersions.mockReset().mockResolvedValue([
            { id: 'doc-abc123', revision: 2, lastEditor: 'ai', createdAt: '2026-06-12T02:00:00.000Z' },
            { id: 'doc-abc123', revision: 1, lastEditor: 'user', createdAt: '2026-06-12T01:00:00.000Z' },
        ]);
        mocks.remote.getVersion.mockReset().mockResolvedValue({ id: 'doc-abc123', revision: 1, lastEditor: 'user', content: '# rev1' });
        mocks.remote.listComments.mockReset().mockResolvedValue([]);
        mocks.remote.addComment.mockReset().mockImplementation((_ws: string, _kind: string, _id: string, body: any) =>
            Promise.resolve({ id: 'c-new', status: 'open', ...body }));
        mocks.remote.setCommentStatus.mockReset();
        mocks.remote.deleteComment.mockReset().mockResolvedValue(undefined);
        mocks.remote.notesSaveContent.mockReset().mockResolvedValue(undefined);
    });

    afterEach(() => {
        cleanup();
        vi.useRealTimers();
        resetCloneRegistryForTests();
        vi.restoreAllMocks();
        if (originalRangeRects) Object.defineProperty(Range.prototype, 'getClientRects', originalRangeRects);
        else Reflect.deleteProperty(Range.prototype, 'getClientRects');
    });

    async function renderPanel(extra: Record<string, unknown> = {}) {
        render(<CanvasPanel workspaceId="ws-remote" canvasId="doc-abc123" liveEvent={null} {...extra as any} />);
        await waitFor(() => expect(screen.getByTestId('canvas-panel-revision').textContent).toBe('rev 2'));
    }

    it('loads the canvas, its history, and its comments from the remote server', async () => {
        await renderPanel();

        expect(mocks.remote.get).toHaveBeenCalledWith(recordRequest('ws-remote', 'doc-abc123'));
        await waitFor(() => expect(mocks.remote.listVersions).toHaveBeenCalledWith(recordRequest('ws-remote', 'doc-abc123', { versions: true })));
        expect(mocks.remote.listComments).toHaveBeenCalledWith('ws-remote', 'artifact', 'doc-abc123');
    });

    it('autosaves an edit to the remote server against the remote revision', async () => {
        await renderPanel();

        fireEvent.click(screen.getByTestId('canvas-panel-mode-edit'));
        fireEvent.change(screen.getByTestId('canvas-panel-editor'), { target: { value: '# Edited remotely' } });
        await act(async () => { await vi.advanceTimersByTimeAsync(800); });

        expect(mocks.remote.save).toHaveBeenCalledWith(recordRequest('ws-remote', 'doc-abc123', {
            content: '# Edited remotely', baseRevision: '2',
        }));
    });

    it('fetches an older revision from the remote server', async () => {
        await renderPanel();
        await waitFor(() => expect(screen.getByTestId('canvas-panel-version-older')).not.toHaveProperty('disabled', true));

        fireEvent.click(screen.getByTestId('canvas-panel-version-older'));

        await waitFor(() => expect(mocks.remote.getVersion).toHaveBeenCalledWith(recordRequest('ws-remote', 'doc-abc123', { revision: '1' })));
    });

    it('writes an anchored comment to the remote server', async () => {
        await renderPanel();

        fireEvent.click(screen.getByTestId('canvas-panel-mode-edit'));
        const editor = screen.getByTestId('canvas-panel-editor') as HTMLTextAreaElement;
        editor.setSelectionRange(0, 6);
        fireEvent.select(editor);
        fireEvent.click(await screen.findByTestId('canvas-panel-add-comment'));
        fireEvent.change(screen.getByTestId('canvas-panel-comment-input'), { target: { value: 'tighten this' } });
        fireEvent.click(screen.getByTestId('canvas-panel-comment-submit'));

        await waitFor(() => expect(mocks.remote.addComment).toHaveBeenCalledWith(
            'ws-remote', 'artifact', 'doc-abc123', { selectedText: '# Remo', comment: 'tighten this' },
        ));
    });

    it('saves to the remote workspace Notes tree', async () => {
        await renderPanel();

        fireEvent.click(screen.getByTestId('canvas-panel-export'));
        fireEvent.click(screen.getByTestId('canvas-panel-export-notes'));

        await waitFor(() => expect(mocks.remote.notesSaveContent).toHaveBeenCalledWith(
            'ws-remote', 'canvases/doc.md', '# Remote body',
        ));
    });

    it.each(['ws-remote', 'owner-alias'])('keeps Kusto Run, chart saves and Ask AI on the explicit %s route', async routingRef => {
        // The raw ID has no registry route in the alias case. Only the host's
        // explicit alias identifies the server that returned the record.
        resetCloneRegistryForTests();
        registerCloneBaseUrls([{ workspaceId: routingRef, baseUrl: 'http://remote.example' }]);
        const canvas = makeCanvas({
            type: 'kusto',
            content: JSON.stringify({
                query: 'T | take 1', clusterUrl: 'https://help.kusto.windows.net', database: 'Samples',
                columns: [], rows: [], truncated: false,
            }),
        });
        mocks.remote.get.mockResolvedValue(canvas);
        mocks.remote.run.mockResolvedValue({ ...canvas, revision: 3, content: JSON.stringify({
            ...JSON.parse(canvas.content), columns: [{ name: 'Count', type: 'long' }], rows: [[42]],
            lastRun: { status: 'success', rowCount: 1 },
        }) });
        await renderPanel({ routingRef });
        fireEvent.change(screen.getByTestId('kusto-query'), { target: { value: 'T | count' } });
        fireEvent.keyDown(screen.getByTestId('kusto-query'), { key: 'Enter', ctrlKey: true });
        await waitFor(() => expect(screen.getByTestId('canvas-panel-revision')).toHaveTextContent('rev 3'));
        expect(screen.getByText('42')).toBeInTheDocument();
        expect(mocks.remote.run).toHaveBeenCalledExactlyOnceWith(recordRequest('ws-remote', 'doc-abc123', { kusto: {
            query: 'T | count', clusterUrl: 'https://help.kusto.windows.net', database: 'Samples',
        } }));
        expect(mocks.local.run).not.toHaveBeenCalled();
        expect(mocks.remote.save).not.toHaveBeenCalled();
        expect(mocks.remote.sendMessage).not.toHaveBeenCalled();
        expect(mocks.local.sendMessage).not.toHaveBeenCalled();

        const result = mocks.remote.run.mock.results[0].value;
        const saved = await result;
        mocks.remote.save.mockImplementation((request: { content: string }) =>
            Promise.resolve({ ...saved, revision: 4, content: request.content }));
        fireEvent.click(screen.getByTestId('kusto-view-chart'));
        fireEvent.click(screen.getByTestId('kusto-chart-type-line'));
        await waitFor(() => expect(mocks.remote.save).toHaveBeenCalledWith(recordRequest('ws-remote', 'doc-abc123', {
            baseRevision: '3', content: expect.any(String),
        })));
        expect(mocks.local.save).not.toHaveBeenCalled();
        fireEvent.click(screen.getByTestId('kusto-ask-toggle'));
        fireEvent.change(screen.getByTestId('kusto-ask-input'), { target: { value: 'explain this result' } });
        fireEvent.click(screen.getByTestId('kusto-ask-send'));
        await waitFor(() => expect(mocks.remote.sendMessage).toHaveBeenCalledWith(
            'proc-1', expect.objectContaining({ content: expect.stringContaining('explain this result') }),
            { workspace: 'ws-remote' },
        ));
        expect(mocks.local.sendMessage).not.toHaveBeenCalled();
    });

    it('creates a Kusto canvas on the remote server', async () => {
        // The "New Kusto query" button only renders on a Kusto canvas, so the
        // panel has to be opened on one to reach the remote create call.
        mocks.remote.get.mockResolvedValue(makeCanvas({
            type: 'kusto',
            content: JSON.stringify({
                query: 'T | take 1', clusterUrl: '', database: '',
                columns: [], rows: [], truncated: false,
            }),
        }));
        await renderPanel({ onSelectCanvas: vi.fn(), onCanvasCreated: vi.fn() });

        fireEvent.click(screen.getByTestId('canvas-panel-new-kusto'));

        await waitFor(() => expect(mocks.remote.list).toHaveBeenCalledWith(expect.objectContaining({ root: expect.objectContaining({ id: 'ws-remote' }) })));
        await waitFor(() => expect(mocks.remote.create).toHaveBeenCalledWith(expect.objectContaining({
            root: { kind: 'ROOT_KIND_ARTIFACTS', id: 'ws-remote', name: 'proc-1' }, format: 'kusto', name: 'Kusto Query',
        })));
    });

});
