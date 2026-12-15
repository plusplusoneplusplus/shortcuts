/**
 * @vitest-environment jsdom
 *
 * useCanvasRecord — the concurrency-critical kernel: load, live-update
 * reconciliation, reload nonce, and debounced revision-checked autosave.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { recordDoc, recordRequest, recordsClient, rpcError } from '../../../helpers/canvas-rpc';

import { useCanvasRecord } from '../../../../src/react/features/canvas/hooks/useCanvasRecord';
import { readCachedCanvas, rememberCanvas } from '../../../../src/react/features/canvas/canvasRecordCache';

function makeCanvas(overrides: Record<string, unknown> = {}) {
    return {
        id: 'doc-abc123',
        workspaceId: 'ws-1',
        title: 'My Plan',
        type: 'markdown',
        revision: 1,
        createdAt: '2026-06-12T00:00:00.000Z',
        updatedAt: '2026-06-12T00:00:00.000Z',
        lastEditor: 'ai',
        content: '# Plan body',
        ...overrides,
    } as any;
}

function conflictError() {
    return rpcError('aborted', 'revision-conflict');
}

describe('useCanvasRecord', () => {
    let get: ReturnType<typeof vi.fn>;
    let save: ReturnType<typeof vi.fn>;
    let client: any;

    beforeEach(() => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        get = vi.fn().mockResolvedValue(makeCanvas());
        save = vi.fn();
        client = recordsClient({ getFile: get, updateFile: save });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    function mount(props: Record<string, unknown> = {}) {
        return renderHook(
            (p: any) => useCanvasRecord(p),
            {
                initialProps: {
                    client, workspaceId: 'ws-1', canvasId: 'doc-abc123', liveEvent: null, ...props,
                } as any,
            },
        );
    }

    it('loads the canvas, seeds the draft, and bumps the load nonce', async () => {
        const { result } = mount();

        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(get).toHaveBeenCalledWith(recordRequest('ws-1', 'doc-abc123'));
        expect(result.current.canvas?.name).toBe('My Plan');
        expect(result.current.draft).toBe('# Plan body');
        expect(result.current.dirty).toBe(false);
        expect(result.current.loadNonce).toBe(1);
        expect(result.current.loadError).toBeNull();
    });

    it('surfaces a load error and leaves the nonce at zero so best-effort refetches are skipped', async () => {
        get.mockRejectedValue(new Error('boom'));
        const { result } = mount();

        await waitFor(() => expect(result.current.loadError).toBe('Failed to load canvas'));
        expect(result.current.loading).toBe(false);
        expect(result.current.loadNonce).toBe(0);
    });

    it.each([
        ['not_found', 'Canvas not found in this workspace'],
        ['permission_denied', 'You do not have access to this canvas'],
        ['unauthenticated', 'You do not have access to this canvas'],
        ['internal', 'Failed to load canvas'],
    ])('names a %s load failure', async (code, message) => {
        get.mockRejectedValue(rpcError(code, 'x'));
        const { result } = mount();

        await waitFor(() => expect(result.current.loadError).toBe(message));
    });

    it('autosaves a debounced edit against the loaded revision', async () => {
        save.mockResolvedValue(makeCanvas({ revision: 2 }));
        const { result } = mount();
        await waitFor(() => expect(result.current.loading).toBe(false));

        act(() => result.current.editDraft('# Edited'));
        expect(result.current.dirty).toBe(true);
        expect(save).not.toHaveBeenCalled();

        await act(async () => { await vi.advanceTimersByTimeAsync(800); });

        expect(save).toHaveBeenCalledWith(recordRequest('ws-1', 'doc-abc123', { content: '# Edited', baseRevision: '1' }));
        await waitFor(() => expect(result.current.saveState).toBe('saved'));
        expect(result.current.dirty).toBe(false);
        // The server echo must not clobber the text the user actually typed.
        expect(result.current.canvas?.content).toBe('# Edited');
        expect(result.current.canvas?.revision).toBe('2');
    });

    it('keeps the dirty mark when the user types while a save is in flight', async () => {
        let release: (v: unknown) => void = () => {};
        save.mockImplementation(() => new Promise(resolve => { release = resolve; }));
        const { result } = mount();
        await waitFor(() => expect(result.current.loading).toBe(false));

        act(() => result.current.editDraft('first'));
        await act(async () => { await vi.advanceTimersByTimeAsync(800); });
        expect(result.current.saveState).toBe('saving');

        act(() => result.current.editDraft('first + second'));
        await act(async () => { release(makeCanvas({ revision: 2 })); });

        expect(result.current.dirty).toBe(true);
        expect(result.current.saveState).not.toBe('saved');
        expect(result.current.draft).toBe('first + second');
    });

    it('saveNow writes the draft immediately and reports that it landed', async () => {
        save.mockResolvedValue(makeCanvas({ revision: 2 }));
        const { result } = mount();
        await waitFor(() => expect(result.current.loading).toBe(false));

        act(() => result.current.editDraft('# Edited'));
        let saved: boolean | undefined;
        await act(async () => { saved = await result.current.saveNow(); });

        expect(saved).toBe(true);
        expect(save).toHaveBeenCalledWith(recordRequest('ws-1', 'doc-abc123', { content: '# Edited', baseRevision: '1' }));
        expect(result.current.dirty).toBe(false);

        // The pending debounce was cancelled by the explicit save, so letting
        // the timer run does not write the same edit a second time.
        await act(async () => { await vi.advanceTimersByTimeAsync(800); });
        expect(save).toHaveBeenCalledTimes(1);
    });

    it('saveNow on a clean canvas succeeds without writing', async () => {
        const { result } = mount();
        await waitFor(() => expect(result.current.loading).toBe(false));

        let saved: boolean | undefined;
        await act(async () => { saved = await result.current.saveNow(); });

        expect(saved).toBe(true);
        expect(save).not.toHaveBeenCalled();
    });

    it('saveNow reports failure — and leaves the draft dirty — when the write is refused', async () => {
        save.mockRejectedValueOnce(new Error('offline'));
        const { result } = mount();
        await waitFor(() => expect(result.current.loading).toBe(false));

        act(() => result.current.editDraft('# Edited'));
        let saved: boolean | undefined;
        await act(async () => { saved = await result.current.saveNow(); });

        expect(saved).toBe(false);
        expect(result.current.saveState).toBe('error');
        expect(result.current.dirty).toBe(true);
        expect(result.current.draft).toBe('# Edited');

        // A 409 is a failure too: the canvas moved under the draft.
        save.mockRejectedValueOnce(conflictError());
        await act(async () => { saved = await result.current.saveNow(); });
        expect(saved).toBe(false);
        expect(result.current.saveState).toBe('conflict');
    });

    it('saveNow reports failure when the user typed while the write was in flight', async () => {
        // The write landed, but not the text on screen — a caller closing the
        // canvas must not be told the edits are safe.
        let release: (v: unknown) => void = () => {};
        save.mockImplementation(() => new Promise(resolve => { release = resolve; }));
        const { result } = mount();
        await waitFor(() => expect(result.current.loading).toBe(false));

        act(() => result.current.editDraft('first'));
        let saved: Promise<boolean> | undefined;
        act(() => { saved = result.current.saveNow(); });
        act(() => result.current.editDraft('first + second'));
        await act(async () => { release(makeCanvas({ revision: 2 })); });

        expect(await saved!).toBe(false);
        expect(result.current.dirty).toBe(true);
    });

    it('flags a 409 as a conflict and any other failure as an error', async () => {
        save.mockRejectedValueOnce(conflictError());
        const { result } = mount();
        await waitFor(() => expect(result.current.loading).toBe(false));

        act(() => result.current.editDraft('a'));
        await act(async () => { await vi.advanceTimersByTimeAsync(800); });
        await waitFor(() => expect(result.current.saveState).toBe('conflict'));

        save.mockRejectedValueOnce(new Error('offline'));
        act(() => result.current.editDraft('b'));
        await act(async () => { await vi.advanceTimersByTimeAsync(800); });
        await waitFor(() => expect(result.current.saveState).toBe('error'));
    });

    it('refetches on a newer live update when the draft is clean', async () => {
        const { result, rerender } = mount();
        await waitFor(() => expect(result.current.loading).toBe(false));
        get.mockResolvedValue(makeCanvas({ revision: 2, content: '# From the AI' }));

        rerender({ client, workspaceId: 'ws-1', canvasId: 'doc-abc123', liveEvent: { canvasId: 'doc-abc123', revision: 2 } } as any);

        await waitFor(() => expect(result.current.draft).toBe('# From the AI'));
        expect(result.current.remoteUpdatePending).toBe(false);
        expect(result.current.loadNonce).toBe(2);
    });

    it('flags a pending remote update instead of clobbering a dirty draft', async () => {
        const { result, rerender } = mount();
        await waitFor(() => expect(result.current.loading).toBe(false));
        act(() => result.current.editDraft('my unsaved words'));
        get.mockClear();

        rerender({ client, workspaceId: 'ws-1', canvasId: 'doc-abc123', liveEvent: { canvasId: 'doc-abc123', revision: 2 } } as any);

        await waitFor(() => expect(result.current.remoteUpdatePending).toBe(true));
        expect(get).not.toHaveBeenCalled();
        expect(result.current.draft).toBe('my unsaved words');
    });

    it('ignores a live update for another canvas or at an already-seen revision', async () => {
        const { result, rerender } = mount();
        await waitFor(() => expect(result.current.loading).toBe(false));
        get.mockClear();

        rerender({ client, workspaceId: 'ws-1', canvasId: 'doc-abc123', liveEvent: { canvasId: 'other', revision: 9 } } as any);
        rerender({ client, workspaceId: 'ws-1', canvasId: 'doc-abc123', liveEvent: { canvasId: 'doc-abc123', revision: 1 } } as any);

        expect(get).not.toHaveBeenCalled();
        expect(result.current.remoteUpdatePending).toBe(false);
    });

    it('reloads when reloadNonce changes, but never over a dirty draft', async () => {
        const { result, rerender } = mount({ reloadNonce: 0 });
        await waitFor(() => expect(result.current.loading).toBe(false));
        get.mockClear().mockResolvedValue(makeCanvas({ revision: 5, content: '# Newer' }));

        rerender({ client, workspaceId: 'ws-1', canvasId: 'doc-abc123', liveEvent: null, reloadNonce: 1 } as any);
        await waitFor(() => expect(result.current.draft).toBe('# Newer'));

        act(() => result.current.editDraft('local work'));
        get.mockClear();
        rerender({ client, workspaceId: 'ws-1', canvasId: 'doc-abc123', liveEvent: null, reloadNonce: 2 } as any);

        expect(get).not.toHaveBeenCalled();
        expect(result.current.draft).toBe('local work');
    });

    it('reload discards the local draft and clears the conflict state', async () => {
        save.mockRejectedValue(conflictError());
        const { result } = mount();
        await waitFor(() => expect(result.current.loading).toBe(false));
        act(() => result.current.editDraft('doomed edit'));
        await act(async () => { await vi.advanceTimersByTimeAsync(800); });
        await waitFor(() => expect(result.current.saveState).toBe('conflict'));

        get.mockResolvedValue(makeCanvas({ revision: 4, content: '# Server truth' }));
        await act(async () => { await result.current.reload(); });

        expect(result.current.draft).toBe('# Server truth');
        expect(result.current.dirty).toBe(false);
        expect(result.current.saveState).toBe('idle');
    });

    it('re-loads and resets state when the canvas id changes', async () => {
        const { result, rerender } = mount();
        await waitFor(() => expect(result.current.loading).toBe(false));
        get.mockResolvedValue(makeCanvas({ id: 'doc-def456', title: 'Other', content: '# Other' }));

        rerender({ client, workspaceId: 'ws-1', canvasId: 'doc-def456', liveEvent: null } as any);

        await waitFor(() => expect(result.current.canvas?.name).toBe('Other'));
        expect(get).toHaveBeenLastCalledWith(recordRequest('ws-1', 'doc-def456'));
        expect(result.current.draft).toBe('# Other');
    });

    it('adoptSaved takes an externally saved canvas as the clean current state', async () => {
        const { result } = mount();
        await waitFor(() => expect(result.current.loading).toBe(false));
        act(() => result.current.editDraft('scratch'));

        act(() => result.current.adoptSaved(recordDoc(makeCanvas({ revision: 7, content: '# Saved elsewhere' }))));

        expect(result.current.canvas?.revision).toBe('7');
        expect(result.current.draft).toBe('# Saved elsewhere');
        expect(result.current.dirty).toBe(false);
        expect(result.current.saveState).toBe('saved');
    });

    describe('reopening a canvas this page already loaded', () => {
        function notFound() {
            return rpcError('not_found', 'not found');
        }

        it('paints the cached copy at once, then takes the server copy', async () => {
            rememberCanvas('ws-1', recordDoc(makeCanvas({ content: '# Cached' })));
            let resolve!: (canvas: unknown) => void;
            get.mockReturnValue(new Promise(r => { resolve = r; }));

            const { result } = mount();

            expect(result.current.loading).toBe(false);
            expect(result.current.draft).toBe('# Cached');
            await act(async () => { resolve(makeCanvas({ revision: 2, content: '# Fresh' })); });
            expect(result.current.canvas?.revision).toBe('2');
            expect(result.current.draft).toBe('# Fresh');
            expect(result.current.loadNonce).toBe(1);
        });

        it('keeps edits typed before the server copy lands and flags a newer revision', async () => {
            rememberCanvas('ws-1', recordDoc(makeCanvas({ content: '# Cached' })));
            let resolve!: (canvas: unknown) => void;
            get.mockReturnValue(new Promise(r => { resolve = r; }));
            const { result } = mount();

            act(() => result.current.editDraft('# Typing'));
            await act(async () => { resolve(makeCanvas({ revision: 2, content: '# Fresh' })); });

            expect(result.current.draft).toBe('# Typing');
            expect(result.current.dirty).toBe(true);
            expect(result.current.remoteUpdatePending).toBe(true);
        });

        it('keeps showing the cached copy when the server cannot be reached', async () => {
            rememberCanvas('ws-1', recordDoc(makeCanvas({ content: '# Cached' })));
            get.mockRejectedValue(new Error('offline'));
            const { result } = mount();

            await waitFor(() => expect(get).toHaveBeenCalled());
            await act(async () => {});
            expect(result.current.loadError).toBeNull();
            expect(result.current.draft).toBe('# Cached');
        });

        it('says the canvas is gone, and forgets it, when the server no longer has it', async () => {
            rememberCanvas('ws-1', recordDoc(makeCanvas({ content: '# Cached' })));
            get.mockRejectedValue(notFound());
            const { result } = mount();

            await waitFor(() => expect(result.current.loadError).toBe('Canvas not found in this workspace'));
            expect(readCachedCanvas('ws-1', 'doc-abc123')).toBeNull();
        });

        it('remembers what it loaded and saved for the next open', async () => {
            const { result, unmount } = mount();
            await waitFor(() => expect(result.current.loading).toBe(false));
            expect(readCachedCanvas('ws-1', 'doc-abc123')?.content).toBe('# Plan body');

            save.mockResolvedValue(makeCanvas({ revision: 2 }));
            act(() => result.current.editDraft('# Edited'));
            await act(async () => { await result.current.saveNow(); });
            unmount();

            expect(readCachedCanvas('ws-1', 'doc-abc123')).toMatchObject({ revision: '2', content: '# Edited' });
        });
    });
});
