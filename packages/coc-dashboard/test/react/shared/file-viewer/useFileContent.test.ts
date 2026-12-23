/**
 * Tests for the shared `useFileContent` state machine.
 *
 * PreviewPane's suite already covers this through the DOM; what is only
 * reachable here is the hook's own contract — the abort-on-key-change ordering,
 * the oversize cut, and save's return value — plus the read-only buffer case
 * that no host exercises directly today.
 */
/* @vitest-environment jsdom */

import { describe, it, expect, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useFileContent, MAX_FILE_VIEW_SIZE } from '../../../../src/react/shared/file-viewer/useFileContent';
import type { FileBlob } from '../../../../src/react/shared/file-viewer/types';

const text = (content: string): FileBlob => ({ content, encoding: 'utf-8', mimeType: 'text/plain' });

describe('useFileContent', () => {
    it('preserves edits made during an in-flight save and rejects duplicate saves', async () => {
        let finish!: () => void;
        const write = vi.fn().mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
        const { result } = renderHook(() => useFileContent({ key: 'a', read: vi.fn().mockResolvedValue(text('one')), write }));
        await waitFor(() => expect(result.current.loading).toBe(false));
        let save!: Promise<boolean>;
        act(() => {
            result.current.onChange('two');
            save = result.current.save();
        });
        expect(write).toHaveBeenCalledWith('two');
        await act(async () => { expect(await result.current.save()).toBe(false); });
        act(() => result.current.onChange('three'));
        await act(async () => { finish(); expect(await save).toBe(true); });
        expect(result.current.isDirty).toBe(true);
        expect(result.current.editedContent).toBe('three');
        act(() => { expect(result.current.discard()).toBe('two'); });
    });

    it('does not clear another file buffer when an older save completes after a key switch', async () => {
        let finish!: () => void;
        const write = vi.fn().mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
        const read = vi.fn().mockResolvedValue(text('initial'));
        const { result, rerender } = renderHook(({ key }) => useFileContent({ key, read, write }), { initialProps: { key: 'a' } });
        await waitFor(() => expect(result.current.loading).toBe(false));
        let save!: Promise<boolean>;
        act(() => { result.current.onChange('old edit'); save = result.current.save(); });
        rerender({ key: 'b' });
        await waitFor(() => expect(result.current.loading).toBe(false));
        act(() => result.current.onChange('new edit'));
        await act(async () => { finish(); expect(await save).toBe(false); });
        expect(result.current.editedContent).toBe('new edit');
        expect(result.current.isDirty).toBe(true);
    });

    it('loads, exposes the blob, and seeds the edit buffer', async () => {
        const read = vi.fn().mockResolvedValue(text('hello'));
        const { result } = renderHook(() => useFileContent({ key: 'a', read }));

        expect(result.current.loading).toBe(true);
        expect(result.current.status).toBe('loading');
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.status).toBe('ready');
        expect(result.current.blob).toEqual(text('hello'));
        expect(result.current.editedContent).toBe('hello');
        expect(result.current.isDirty).toBe(false);
    });

    it('reports a read failure and recovers on retry', async () => {
        const read = vi.fn()
            .mockRejectedValueOnce(new Error('boom'))
            .mockResolvedValueOnce(text('ok'));
        const onError = vi.fn();
        const { result } = renderHook(() => useFileContent({ key: 'a', read, onError }));

        await waitFor(() => expect(result.current.error).toBe('boom'));
        expect(result.current.status).toBe('error');
        expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }));

        act(() => { result.current.retry(); });
        await waitFor(() => expect(result.current.displayBlob).toEqual(text('ok')));
        expect(result.current.error).toBeNull();
    });

    it('falls back to a generic message when the error has none', async () => {
        const read = vi.fn().mockRejectedValue(new Error(''));
        const { result } = renderHook(() => useFileContent({ key: 'a', read }));
        await waitFor(() => expect(result.current.error).toBe('Failed to load file'));
    });

    it('aborts the in-flight read and drops its result when the key changes', async () => {
        const seen: AbortSignal[] = [];
        let resolveFirst: ((b: FileBlob) => void) | undefined;
        const read = vi.fn((signal: AbortSignal) => {
            seen.push(signal);
            return seen.length === 1
                ? new Promise<FileBlob>((resolve) => { resolveFirst = resolve; })
                : Promise.resolve(text('second'));
        });

        const { result, rerender } = renderHook(
            ({ key }) => useFileContent({ key, read }),
            { initialProps: { key: 'a' } },
        );
        rerender({ key: 'b' });
        await waitFor(() => expect(result.current.editedContent).toBe('second'));

        expect(seen[0].aborted).toBe(true);
        await act(async () => { resolveFirst?.(text('first')); });
        expect(result.current.editedContent).toBe('second');
    });

    it('truncates oversized text and leaves the raw blob intact', async () => {
        const big = 'x'.repeat(MAX_FILE_VIEW_SIZE + 10);
        const read = vi.fn().mockResolvedValue(text(big));
        const { result } = renderHook(() => useFileContent({ key: 'a', read }));

        await waitFor(() => expect(result.current.isOversized).toBe(true));
        expect(result.current.displayBlob?.content).toHaveLength(MAX_FILE_VIEW_SIZE);
        expect(result.current.blob?.content).toHaveLength(MAX_FILE_VIEW_SIZE + 10);
    });

    it.each([MAX_FILE_VIEW_SIZE - 1, MAX_FILE_VIEW_SIZE])('fully displays and saves %i-byte text', async (size) => {
        expect(MAX_FILE_VIEW_SIZE).toBe(10 * 1024 * 1024);
        const content = 'x'.repeat(size);
        const write = vi.fn().mockResolvedValue(undefined);
        const { result } = renderHook(() => useFileContent({ key: 'a', read: vi.fn().mockResolvedValue(text(content)), write }));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.isOversized).toBe(false);
        expect(result.current.displayBlob?.content).toBe(content);
        act(() => result.current.onChange(content.slice(0, -1) + 'y'));
        await act(async () => { expect(await result.current.save()).toBe(true); });
        expect(write).toHaveBeenCalledWith(content.slice(0, -1) + 'y');
    });

    it('fully displays Unicode at the UTF-8 byte cap', async () => {
        const content = '😀'.repeat(MAX_FILE_VIEW_SIZE / 4);
        const { result } = renderHook(() => useFileContent({ key: 'a', read: vi.fn().mockResolvedValue(text(content)) }));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.isOversized).toBe(false);
        expect(result.current.displayBlob?.content).toBe(content);
    });

    it('preserves a leading BOM when truncating', async () => {
        const prefix = '\uFEFF' + 'x'.repeat(MAX_FILE_VIEW_SIZE - 3);
        const { result } = renderHook(() => useFileContent({ key: 'a', read: vi.fn().mockResolvedValue(text(prefix + 'y')) }));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.isOversized).toBe(true);
        expect(result.current.displayBlob?.content).toBe(prefix);
    });

    it.each([['é', 1], ['中', 2], ['😀', 3]] as const)('truncates before an incomplete %s and blocks writes', async (character, spareBytes) => {
        const prefix = 'x'.repeat(MAX_FILE_VIEW_SIZE - spareBytes);
        const content = prefix + character;
        // UTF-16 character count alone would incorrectly allow this file.
        expect(content.length).toBeLessThanOrEqual(MAX_FILE_VIEW_SIZE);
        const write = vi.fn();
        const { result } = renderHook(() => useFileContent({ key: 'a', read: vi.fn().mockResolvedValue(text(content)), write }));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.isOversized).toBe(true);
        expect(result.current.displayBlob?.content).toBe(prefix);
        expect(result.current.blob?.content).toBe(content);
        act(() => result.current.onChange('partial overwrite'));
        expect(result.current.isDirty).toBe(false);
        expect(result.current.editedContent).toBe(content);
        await act(async () => { expect(await result.current.save()).toBe(false); });
        expect(write).not.toHaveBeenCalled();
    });

    it('does not seed or truncate the edit buffer for binary content', async () => {
        const read = vi.fn().mockResolvedValue({ content: 'AAAA', encoding: 'base64', mimeType: 'image/png' } as FileBlob);
        const { result } = renderHook(() => useFileContent({ key: 'a', read }));

        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.editedContent).toBe('');
        expect(result.current.isOversized).toBe(false);
        expect(result.current.displayBlob).toEqual(result.current.blob);
    });

    it('tracks edits and writes them through, clearing dirty on success', async () => {
        const write = vi.fn().mockResolvedValue(undefined);
        const { result } = renderHook(() => useFileContent({ key: 'a', read: vi.fn().mockResolvedValue(text('one')), write }));
        await waitFor(() => expect(result.current.loading).toBe(false));

        act(() => { result.current.onChange('two'); });
        expect(result.current.isDirty).toBe(true);
        expect(result.current.displayBlob?.content).toBe('two');

        let saved: boolean | undefined;
        await act(async () => { saved = await result.current.save(); });
        expect(saved).toBe(true);
        expect(write).toHaveBeenCalledWith('two');
        expect(result.current.isDirty).toBe(false);
        expect(result.current.isSaving).toBe(false);
    });

    it('surfaces a failed write as an error and stays dirty', async () => {
        const write = vi.fn().mockRejectedValue(new Error('disk full'));
        const { result } = renderHook(() => useFileContent({ key: 'a', read: vi.fn().mockResolvedValue(text('one')), write }));
        await waitFor(() => expect(result.current.loading).toBe(false));

        act(() => { result.current.onChange('two'); });
        let saved: boolean | undefined;
        await act(async () => { saved = await result.current.save(); });
        expect(saved).toBe(false);
        expect(result.current.saveError).toBe('disk full');
        expect(result.current.error).toBeNull();
        expect(result.current.displayBlob?.content).toBe('two');
        expect(result.current.isDirty).toBe(true);
    });

    it('ignores edits and refuses to save when no write is injected', async () => {
        const { result } = renderHook(() => useFileContent({ key: 'a', read: vi.fn().mockResolvedValue(text('one')) }));
        await waitFor(() => expect(result.current.loading).toBe(false));

        act(() => { result.current.onChange('two'); });
        expect(result.current.isDirty).toBe(false);
        expect(result.current.editedContent).toBe('one');

        let saved: boolean | undefined;
        await act(async () => { saved = await result.current.save(); });
        expect(saved).toBe(false);
    });

    it('discards a dirty buffer when the key changes', async () => {
        const read = vi.fn()
            .mockResolvedValueOnce(text('one'))
            .mockResolvedValueOnce(text('other'));
        const write = vi.fn();
        const { result, rerender } = renderHook(
            ({ key }) => useFileContent({ key, read, write }),
            { initialProps: { key: 'a' } },
        );
        await waitFor(() => expect(result.current.loading).toBe(false));
        act(() => { result.current.onChange('edited'); });
        expect(result.current.isDirty).toBe(true);

        rerender({ key: 'b' });
        await waitFor(() => expect(result.current.editedContent).toBe('other'));
        expect(result.current.isDirty).toBe(false);
    });

    it('does not refetch when only the read identity changes', async () => {
        const read = vi.fn().mockResolvedValue(text('one'));
        const { result, rerender } = renderHook(() => useFileContent({ key: 'a', read: (s) => read(s) }));
        await waitFor(() => expect(result.current.loading).toBe(false));
        rerender();
        rerender();
        expect(read).toHaveBeenCalledTimes(1);
    });

    describe('reload', () => {
        function deferred() {
            let resolve!: (blob: FileBlob) => void;
            let reject!: (err: Error) => void;
            const promise = new Promise<FileBlob>((res, rej) => { resolve = res; reject = rej; });
            return { promise, resolve, reject };
        }

        it('re-reads in place: the buffer stays until the new bytes replace it', async () => {
            const read = vi.fn().mockResolvedValueOnce(text('v1'));
            const { result } = renderHook(() => useFileContent({ key: 'a', read, write: vi.fn() }));
            await waitFor(() => expect(result.current.loading).toBe(false));
            act(() => result.current.onChange('dirty'));

            const next = deferred();
            read.mockReturnValueOnce(next.promise);
            const beforeApply = vi.fn();
            let reload!: Promise<unknown>;
            act(() => { reload = result.current.reload(beforeApply); });
            expect(result.current.reloading).toBe(true);
            expect(result.current.loading).toBe(false);
            expect(result.current.editedContent).toBe('dirty');

            await act(async () => { next.resolve(text('v2')); expect(await reload).toEqual({ kind: 'reloaded' }); });
            expect(beforeApply).toHaveBeenCalledTimes(1);
            expect(result.current.reloading).toBe(false);
            expect(result.current.blob?.content).toBe('v2');
            expect(result.current.editedContent).toBe('v2');
            expect(result.current.isDirty).toBe(false);
            act(() => { expect(result.current.discard()).toBe('v2'); });
        });

        it('reports a failed read and keeps the buffer and status', async () => {
            const onError = vi.fn();
            const read = vi.fn().mockResolvedValueOnce(text('v1')).mockRejectedValueOnce(new Error('gone'));
            const { result } = renderHook(() => useFileContent({ key: 'a', read, write: vi.fn(), onError }));
            await waitFor(() => expect(result.current.loading).toBe(false));
            act(() => result.current.onChange('kept'));

            await act(async () => {
                expect(await result.current.reload()).toEqual({ kind: 'failed', message: 'gone' });
            });
            expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'gone' }));
            expect(result.current.status).toBe('ready');
            expect(result.current.editedContent).toBe('kept');
            expect(result.current.isDirty).toBe(true);
            expect(result.current.blob?.content).toBe('v1');
        });

        it('keeps edits and saves that land while the read is in flight', async () => {
            let finishWrite!: () => void;
            const write = vi.fn().mockReturnValue(new Promise<void>(resolve => { finishWrite = resolve; }));
            const read = vi.fn().mockResolvedValueOnce(text('v1'));
            const { result } = renderHook(() => useFileContent({ key: 'a', read, write }));
            await waitFor(() => expect(result.current.loading).toBe(false));

            const typed = deferred();
            read.mockReturnValueOnce(typed.promise);
            let reload!: Promise<unknown>;
            act(() => { reload = result.current.reload(); });
            act(() => result.current.onChange('typed'));
            await act(async () => { typed.resolve(text('v2')); expect(await reload).toEqual({ kind: 'edited' }); });
            expect(result.current.editedContent).toBe('typed');

            const saved = deferred();
            read.mockReturnValueOnce(saved.promise);
            act(() => { reload = result.current.reload(); });
            act(() => { void result.current.save(); });
            await act(async () => { finishWrite(); saved.resolve(text('pre-save disk')); expect(await reload).toEqual({ kind: 'edited' }); });
            expect(result.current.editedContent).toBe('typed');
        });

        it('ignores a concurrent reload and a late answer after the key changes', async () => {
            const read = vi.fn().mockResolvedValueOnce(text('a1'));
            const { result, rerender } = renderHook(({ key }) => useFileContent({ key, read }), { initialProps: { key: 'a' } });
            await waitFor(() => expect(result.current.loading).toBe(false));

            const late = deferred();
            read.mockReturnValueOnce(late.promise);
            let first!: Promise<unknown>;
            act(() => { first = result.current.reload(); });
            await act(async () => { expect(await result.current.reload()).toEqual({ kind: 'stale' }); });
            expect(read).toHaveBeenCalledTimes(2);

            read.mockResolvedValueOnce(text('b1'));
            rerender({ key: 'b' });
            await waitFor(() => expect(result.current.blob?.content).toBe('b1'));
            expect(result.current.reloading).toBe(false);
            await act(async () => { late.resolve(text('a2')); expect(await first).toEqual({ kind: 'stale' }); });
            expect(result.current.blob?.content).toBe('b1');
        });
    });
});
