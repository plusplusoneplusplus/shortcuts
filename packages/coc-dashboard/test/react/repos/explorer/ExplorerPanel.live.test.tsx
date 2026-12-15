import '../../language-servers/fileIdentityMock';
// @vitest-environment jsdom
/**
 * Explorer live updates: server-pushed directory changes re-read only the
 * loaded directories they name, a rescan re-reads everything loaded, an
 * unchanged listing re-renders nothing, and a non-live server falls back to
 * polling while the page is visible.
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';

const treeSpy = vi.fn();
let liveListener: ((event: unknown) => void) | null = null;
const unsubscribeSpy = vi.fn();

vi.mock('../../../../src/react/features/repo-detail/explorer/explorerApi', () => ({
    explorerApi: {
        tree: (...args: unknown[]) => treeSpy(...args),
        searchFiles: vi.fn(async () => ({ results: [] })),
        reveal: vi.fn(),
    },
}));

vi.mock('../../../../src/react/features/repo-detail/explorer/PreviewPane', () => ({
    PreviewPane: () => null,
}));

vi.mock('../../../../src/react/features/repo-detail/explorer/explorerLiveSync', () => ({
    subscribeExplorerLive: (_ws: string, _ref: unknown, listener: (event: unknown) => void) => {
        liveListener = listener;
        return unsubscribeSpy;
    },
}));

import { ExplorerPanel, mergeChildrenMap, sameEntries } from '../../../../src/react/features/repo-detail/explorer/ExplorerPanel';
import { EXPLORER_POLL_MS, EXPLORER_RELOAD_GAP_MS } from '../../../../src/react/features/repo-detail/explorer/useExplorerLiveUpdates';
import { clearExplorerTreeCache } from '../../../../src/react/features/repo-detail/explorer/explorerTreeCache';
import { explorerExpandedStorageKey } from '../../../../src/react/features/repo-detail/explorer/explorerStateStore';
import type { TreeEntry } from '../../../../src/react/features/repo-detail/explorer/types';

const WS = 'ws-live';

const disk: Record<string, TreeEntry[]> = {};

function file(path: string): TreeEntry {
    return { name: path.split('/').pop()!, type: 'file', path };
}
function dir(path: string, children?: TreeEntry[]): TreeEntry {
    return { name: path.split('/').pop()!, type: 'dir', path, ...(children ? { children } : {}) };
}

function resetDisk(): void {
    for (const key of Object.keys(disk)) delete disk[key];
    disk[''] = [dir('src'), dir('docs'), file('README.md')];
    disk.src = [file('src/a.ts')];
    disk.docs = [file('docs/guide.md')];
}

function mockServer(): void {
    treeSpy.mockImplementation(async (_ws: string, options: { path: string; depth?: number }) => {
        const key = options.path === '/' ? '' : options.path;
        const entries = disk[key];
        if (!entries) throw Object.assign(new Error(`Path not found: ${key}`), { status: 404 });
        if (key === '' && options.depth === 2) {
            return { entries: entries.map(e => (e.type === 'dir' ? { ...e, children: disk[e.path] ?? [] } : e)) };
        }
        return { entries };
    });
}

async function mount(): Promise<void> {
    localStorage.setItem(explorerExpandedStorageKey(WS), JSON.stringify(['src']));
    render(<ExplorerPanel workspaceId={WS} mode="editor" />);
    await waitFor(() => expect(screen.getByTestId('tree-node-src/a.ts')).toBeInTheDocument());
    await waitFor(() => expect(liveListener).not.toBeNull());
    treeSpy.mockClear();
}

async function push(event: unknown): Promise<void> {
    await act(async () => { liveListener!(event); });
}

beforeEach(() => {
    localStorage.clear();
    clearExplorerTreeCache();
    liveListener = null;
    unsubscribeSpy.mockReset();
    treeSpy.mockReset();
    resetDisk();
    mockServer();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('ExplorerPanel live updates', () => {
    it('shows a new file in an open folder after a pushed change, re-reading only that folder', async () => {
        await mount();
        await push({ kind: 'status', live: true });
        disk.src = [file('src/a.ts'), file('src/new.ts')];
        await push({ kind: 'changed', dirs: ['src'], rescan: false });
        await waitFor(() => expect(screen.getByTestId('tree-node-src/new.ts')).toBeInTheDocument());
        expect(treeSpy.mock.calls).toEqual([[WS, { path: 'src' }, undefined]]);
        expect(screen.getByTestId('explorer-live-indicator')).toHaveAttribute('data-live', 'true');
    });

    it('updates root-level files through the root listing', async () => {
        await mount();
        disk[''] = [dir('src'), dir('docs'), file('README.md'), file('NEW.md')];
        await push({ kind: 'changed', dirs: [''], rescan: false });
        await waitFor(() => expect(screen.getByTestId('tree-node-NEW.md')).toBeInTheDocument());
        expect(treeSpy.mock.calls).toEqual([[WS, { path: '/' }, undefined]]);
        expect(screen.getByTestId('tree-node-src/a.ts')).toBeInTheDocument();
    });

    it('ignores changes in folders that were never loaded', async () => {
        await mount();
        await push({ kind: 'changed', dirs: ['deep/never/opened'], rescan: false });
        expect(treeSpy).not.toHaveBeenCalled();
    });

    it('removes a deleted file and prunes a folder that vanished', async () => {
        await mount();
        disk.src = [];
        await push({ kind: 'changed', dirs: ['src'], rescan: false });
        await waitFor(() => expect(screen.queryByTestId('tree-node-src/a.ts')).not.toBeInTheDocument());

        delete disk.src;
        disk[''] = [dir('docs'), file('README.md')];
        await push({ kind: 'changed', dirs: [], rescan: true });
        await waitFor(() => expect(screen.queryByTestId('tree-node-src')).not.toBeInTheDocument());
        expect(JSON.parse(localStorage.getItem(explorerExpandedStorageKey(WS)) ?? '[]')).toEqual([]);
    });

    it('re-reads the root and every expanded folder on a rescan, without the refresh spinner', async () => {
        await mount();
        await push({ kind: 'changed', dirs: [], rescan: true });
        await waitFor(() => expect(treeSpy).toHaveBeenCalledTimes(2));
        expect(treeSpy).toHaveBeenCalledWith(WS, { path: '/', depth: 2 }, undefined);
        expect(treeSpy).toHaveBeenCalledWith(WS, { path: 'src' }, undefined);
        expect(screen.getByTestId('explorer-refresh-btn')).not.toBeDisabled();
    });

    it('merges changes that arrive during a reload into one more reload after a pause', async () => {
        await mount();
        const rootReads = () => treeSpy.mock.calls.filter(([, options]) => options.path === '/').length;
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const normal = treeSpy.getMockImplementation()!;
        treeSpy.mockImplementationOnce(async (...args: unknown[]) => { await gate; return normal(...args); });
        await push({ kind: 'changed', dirs: [], rescan: true });
        await waitFor(() => expect(rootReads()).toBe(1));
        for (let i = 0; i < 6; i++) await push({ kind: 'changed', dirs: [], rescan: true });
        release();
        await act(async () => { await new Promise(resolve => setTimeout(resolve, EXPLORER_RELOAD_GAP_MS / 3)); });
        expect(rootReads()).toBe(1);
        await waitFor(() => expect(rootReads()).toBe(2), { timeout: 2000 });
        await act(async () => { await new Promise(resolve => setTimeout(resolve, EXPLORER_RELOAD_GAP_MS + 200)); });
        expect(rootReads()).toBe(2);
    });

    it('polls while the server is not live and stops once it is', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        await mount();
        await act(async () => { await vi.advanceTimersByTimeAsync(EXPLORER_POLL_MS); });
        expect(treeSpy).toHaveBeenCalledWith(WS, { path: '/', depth: 2 }, undefined);
        expect(screen.getByTestId('explorer-live-indicator')).toHaveAttribute('data-live', 'false');

        await push({ kind: 'status', live: true });
        treeSpy.mockClear();
        await act(async () => { await vi.advanceTimersByTimeAsync(EXPLORER_POLL_MS * 2); });
        expect(treeSpy).not.toHaveBeenCalled();
    });

    it('refreshes when the window regains focus', async () => {
        await mount();
        await push({ kind: 'status', live: true });
        await act(async () => { window.dispatchEvent(new Event('focus')); });
        await waitFor(() => expect(treeSpy).toHaveBeenCalledWith(WS, { path: '/', depth: 2 }, undefined));
    });

    it('closes the live channel on unmount', async () => {
        localStorage.setItem(explorerExpandedStorageKey(WS), JSON.stringify(['src']));
        const view = render(<ExplorerPanel workspaceId={WS} mode="editor" />);
        await waitFor(() => expect(liveListener).not.toBeNull());
        view.unmount();
        expect(unsubscribeSpy).toHaveBeenCalledOnce();
    });
});

describe('tree listing merge helpers', () => {
    it('sameEntries compares rows, not identity', () => {
        expect(sameEntries([file('a')], [file('a')])).toBe(true);
        expect(sameEntries([file('a')], [{ ...file('a'), size: 3 }])).toBe(false);
        expect(sameEntries([file('a')], [file('a'), file('b')])).toBe(false);
    });

    it('mergeChildrenMap keeps the previous map when nothing changed', () => {
        const prev = new Map([['src', [file('src/a.ts')]]]);
        expect(mergeChildrenMap(prev, new Map([['src', [file('src/a.ts')]]]))).toBe(prev);
        const next = mergeChildrenMap(prev, new Map([['src', [file('src/b.ts')]]]));
        expect(next).not.toBe(prev);
        expect(next.get('src')).toEqual([file('src/b.ts')]);
    });

    it('mergeChildrenMap drops removed folders and their descendants', () => {
        const prev = new Map([['src', []], ['src/lib', []], ['srcx', []]]);
        expect([...mergeChildrenMap(prev, new Map(), ['src']).keys()]).toEqual(['srcx']);
    });
});
