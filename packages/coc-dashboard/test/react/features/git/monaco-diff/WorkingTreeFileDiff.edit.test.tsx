/**
 * Editing the modified (disk) side of a working-tree diff in the Monaco engine
 * (editable-working-tree-diff AC-01, AC-02, AC-04, AC-05): which stages open for editing, and that
 * Ctrl/Cmd+S writes the edited text to disk through the explorer blob API,
 * keyed by the diff's own workspace. The editor is the owned test adapter.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { createFakeDiffEditor, type FakeDiffEditor } from './fakeDiffEditorAdapter';


// The unstaged editor opens a language document (AC-06); keep the transport inert.
vi.mock('../../../../../src/react/features/language-servers/languageServerClient',
    async () => await import('../../../language-servers/inertTransportMock'));
vi.mock('../../../../../src/react/features/git/hooks/useDiffComments', () => ({
    useDiffComments: () => ({
        comments: [], loading: false, error: null, isEphemeral: false,
        addComment: vi.fn(), updateComment: vi.fn(), deleteComment: vi.fn(),
        resolveComment: vi.fn(), unresolveComment: vi.fn(), askAI: vi.fn(),
        aiLoadingIds: new Set(), aiErrors: new Map(), clearAiError: vi.fn(),
        resolvingIds: new Set(), deletingIds: new Set(),
        refresh: vi.fn(), runRelocation: vi.fn(), copyAllCommentsAsPrompt: vi.fn(),
    }),
}));

vi.mock('../../../../../src/react/contexts/QueueContext', () => ({
    useQueue: () => ({ state: {}, dispatch: vi.fn() }),
}));

vi.mock('../../../../../src/react/layout/ThemeProvider', () => ({
    useTheme: () => ({ theme: 'light', setTheme: () => {} }),
}));

vi.mock('../../../../../src/react/features/git/diff/UnifiedDiffViewer', () => ({
    UnifiedDiffViewer: ({ diff }: { diff: string }) => <div data-testid="classic-viewer">{diff}</div>,
    HunkNavButtons: ({ onNext }: { onNext: () => void }) => <button data-testid="hunk-next" onClick={onNext}>next</button>,
}));

vi.mock('../../../../../src/react/features/repo-detail/explorer', () => ({
    PreviewPane: () => <div data-testid="preview-pane" />,
}));

const writeBlob = vi.fn();
const readBlob = vi.fn();
vi.mock('../../../../../src/react/features/repo-detail/explorer/explorerApi', () => ({
    explorerApi: {
        writeBlob: (...args: unknown[]) => writeBlob(...args),
        readBlob: (...args: unknown[]) => readBlob(...args),
    },
}));

const getGlobal = vi.fn();
const patchGlobal = vi.fn();
vi.mock('../../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ preferences: { getGlobal, patchGlobal } }),
}));

type Content = {
    path: string; fileName: string; language: string; binary: boolean; tooLarge: boolean;
    base: { content: string; ref: string; exists: boolean };
    head: { content: string; ref: string; exists: boolean };
};
function content(original: string, modified: string, extra: Partial<Content> = {}): Content {
    return {
        path: '/repo/src/a.ts', fileName: 'a.ts', language: 'typescript', binary: false, tooLarge: false,
        base: { content: original, ref: 'INDEX', exists: true },
        head: { content: modified, ref: 'WORKTREE', exists: true },
        ...extra,
    };
}
function makeClient() {
    return {
        git: {
            getWorkingTreeFileDiff: vi.fn(async () => ({ diff: '@@ -1 +1 @@\n-a\n+b', truncated: false, totalLines: 2 })),
            getWorkingTreeFileContent: vi.fn(async () => content('a\n', 'b\n')),
        },
    };
}
const clients: Record<string, ReturnType<typeof makeClient>> = {};
vi.mock('../../../../../src/react/repos/cloneRouting', () => ({
    useCocClient: (workspaceId: string) => clients[workspaceId],
}));

import { registerCloneBaseUrls } from '../../../../../src/react/repos/cloneRegistry';
import { WorkingTreeFileDiff, stagedDiskMatchesIndex } from '../../../../../src/react/features/git/working-tree/WorkingTreeFileDiff';
import type { DiffEditorFactory } from '../../../../../src/react/features/git/diff/monacoDiffEditorAdapter';

let fakes: FakeDiffEditor[];
const createDiffEditor: DiffEditorFactory = async (_host, options) => {
    const fake = createFakeDiffEditor(options);
    fakes.push(fake);
    return fake.adapter;
};

async function renderDiff(props: Partial<React.ComponentProps<typeof WorkingTreeFileDiff>> = {}) {
    let view!: ReturnType<typeof render>;
    await act(async () => {
        view = render(
            <WorkingTreeFileDiff
                workspaceId="ws-a"
                filePath="/repo/src/a.ts"
                repoRoot="/repo"
                stage="unstaged"
                createDiffEditor={createDiffEditor}
                {...props}
            />,
        );
    });
    await act(async () => {});
    return view;
}

beforeEach(() => {
    fakes = [];
    localStorage.clear();
    getGlobal.mockReset().mockReturnValue(new Promise(() => {}));
    patchGlobal.mockReset().mockResolvedValue({});
    writeBlob.mockReset().mockResolvedValue({ success: true });
    clients['ws-a'] = makeClient();
    clients['ws-b'] = makeClient();
    readBlob.mockReset().mockImplementation(async (ws: string, path: string) => {
        const disk = await clients[ws].git.getWorkingTreeFileContent(ws, path, 'unstaged');
        return { content: disk.head.content, encoding: 'utf-8', mimeType: 'text/plain', revision: 'r1' };
    });
});

describe('WorkingTreeFileDiff — editable unstaged diff', () => {
    it('refuses a stale disk baseline before writing, and keeps edits until an explicit overwrite', async () => {
        await renderDiff();
        act(() => fakes[0].type('mine\n'));
        readBlob.mockResolvedValue({ content: 'agent edits\n', encoding: 'utf-8', revision: 'r2' });
        await act(async () => { fakes[0].pressSave(); });
        expect(writeBlob).not.toHaveBeenCalled();
        expect(fakes[0].modifiedText).toBe('mine\n');
        expect(screen.getByTestId('file-save-conflict')).toBeTruthy();
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'See disk version' })); });
        expect(screen.getByTestId('file-save-disk-version')).toHaveTextContent('agent edits');
        expect(fakes[0].modifiedText).toBe('mine\n');
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save over disk version' })); });
        expect(writeBlob).toHaveBeenLastCalledWith('ws-a', 'src/a.ts', 'mine\n', undefined, '');
        expect(screen.queryByTestId('working-tree-file-diff-dirty')).toBeNull();
    });

    it('keeps edits on a server refusal after preflight and can reload the disk version', async () => {
        writeBlob.mockRejectedValueOnce(Object.assign(new Error('changed'), { code: 'Aborted' }));
        await renderDiff();
        act(() => fakes[0].type('mine\n'));
        await act(async () => { fakes[0].pressSave(); });
        expect(fakes[0].modifiedText).toBe('mine\n');
        expect(screen.getByTestId('file-save-conflict')).toBeTruthy();
        clients['ws-a'].git.getWorkingTreeFileContent.mockResolvedValue(content('a\n', 'agent edits\n'));
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reload and discard my edits' })); });
        expect(fakes.at(-1)!.modifiedText).toBe('agent edits\n');
        expect(screen.queryByTestId('file-save-conflict')).toBeNull();
    });

    it('saves twice normally using the revision paired with each matching disk read', async () => {
        await renderDiff();
        act(() => fakes[0].type('two\n'));
        await act(async () => { fakes[0].pressSave(); });
        readBlob.mockResolvedValue({ content: 'two\n', encoding: 'utf-8', revision: 'r2' });
        act(() => fakes[0].type('three\n'));
        await act(async () => { fakes[0].pressSave(); });
        expect(writeBlob).toHaveBeenNthCalledWith(1, 'ws-a', 'src/a.ts', 'two\n', undefined, 'r1');
        expect(writeBlob).toHaveBeenNthCalledWith(2, 'ws-a', 'src/a.ts', 'three\n', undefined, 'r2');
        expect(screen.queryByTestId('working-tree-file-diff-dirty')).toBeNull();
    });

    it('opens the modified side for editing and keeps the original read-only', async () => {
        await renderDiff();
        expect(fakes[0].options[0]).toMatchObject({ readOnly: false, originalEditable: false });
        expect(fakes[0].saveCommands.size).toBe(1);
    });

    it('typing then Ctrl/Cmd+S writes the edited text to disk', async () => {
        await renderDiff();
        act(() => fakes[0].type('b\nmore\n'));
        await act(async () => { fakes[0].pressSave(); });
        expect(writeBlob).toHaveBeenCalledTimes(1);
        expect(writeBlob).toHaveBeenCalledWith('ws-a', 'src/a.ts', 'b\nmore\n', undefined, 'r1');
    });

    it('writes to the diff\'s own workspace (multi-repo)', async () => {
        await renderDiff({ workspaceId: 'ws-b' });
        act(() => fakes[0].type('edited\n'));
        await act(async () => { fakes[0].pressSave(); });
        expect(writeBlob).toHaveBeenCalledWith('ws-b', 'src/a.ts', 'edited\n', undefined, 'r1');
    });

    it('Ctrl/Cmd+S with no edits, or after a save, writes nothing more', async () => {
        await renderDiff();
        await act(async () => { fakes[0].pressSave(); });
        expect(writeBlob).not.toHaveBeenCalled();
        act(() => fakes[0].type('x\n'));
        await act(async () => { fakes[0].pressSave(); });
        await act(async () => { fakes[0].pressSave(); });
        expect(writeBlob).toHaveBeenCalledTimes(1);
    });

    it('typing back to the disk text is not an edit to save', async () => {
        await renderDiff();
        act(() => fakes[0].type('changed\n'));
        act(() => fakes[0].type('b\n'));
        await act(async () => { fakes[0].pressSave(); });
        expect(writeBlob).not.toHaveBeenCalled();
    });

    it('a failed write shows the error and a later save retries', async () => {
        writeBlob.mockRejectedValueOnce(new Error('disk full'));
        await renderDiff();
        act(() => fakes[0].type('x\n'));
        await act(async () => { fakes[0].pressSave(); });
        expect(screen.getByTestId('working-tree-file-diff-save-error').textContent).toContain('disk full');
        await act(async () => { fakes[0].pressSave(); });
        expect(writeBlob).toHaveBeenCalledTimes(2);
        expect(screen.queryByTestId('working-tree-file-diff-save-error')).toBeNull();
    });

});

describe('WorkingTreeFileDiff — editable staged diff (disk == index)', () => {
    /** Staged sides HEAD → index; unstaged sides index → disk. */
    function stagedClient(index: string, disk: string, workspaceId = 'ws-a') {
        const client = clients[workspaceId];
        client.git.getWorkingTreeFileContent.mockImplementation(async (_ws: string, _p: string, stage: string) =>
            stage === 'staged'
                ? content('head\n', index, { head: { content: index, ref: 'INDEX', exists: true } })
                : content(index, disk));
        return client;
    }

    it('is editable when the disk file equals the index, and uses the real document URI', async () => {
        stagedClient('b\n', 'b\n');
        await renderDiff({ stage: 'staged' });
        expect(fakes[0].options[0]).toMatchObject({ readOnly: false, originalEditable: false });
        expect(fakes[0].saveCommands.size).toBe(1);
        expect(fakes[0].models[0].modified.uri).not.toMatch(/^coc-diff-ref:/);
        expect(fakes[0].models[0].original.uri).toMatch(/^coc-diff-ref:/);
        expect(screen.queryByTestId('working-tree-file-diff-staged-readonly-note')).toBeNull();
    });

    it('save writes only the disk file of the diff\'s own workspace', async () => {
        const client = stagedClient('b\n', 'b\n', 'ws-b');
        await renderDiff({ stage: 'staged', workspaceId: 'ws-b' });
        act(() => fakes[0].type('b\nedit\n'));
        await act(async () => { fakes[0].pressSave(); });
        expect(writeBlob).toHaveBeenCalledTimes(1);
        expect(writeBlob).toHaveBeenCalledWith('ws-b', 'src/a.ts', 'b\nedit\n', undefined, 'r1');
        // No git calls beyond reading the two content views (never stages).
        expect(Object.keys(client.git).sort()).toEqual(['getWorkingTreeFileContent', 'getWorkingTreeFileDiff']);
    });

    it('stays read-only with a note when the disk file has unstaged changes', async () => {
        stagedClient('b\n', 'c\n');
        await renderDiff({ stage: 'staged' });
        expect(fakes[0].options[0]).toMatchObject({ readOnly: true });
        expect(fakes[0].saveCommands.size).toBe(0);
        expect(fakes[0].models[0].modified.uri).toMatch(/^coc-diff-ref:/);
        expect(screen.getByTestId('working-tree-file-diff-staged-readonly-note').textContent)
            .toContain('File has unstaged changes');
    });

    it('stays read-only when the disk check fails', async () => {
        const client = clients['ws-a'];
        client.git.getWorkingTreeFileContent.mockImplementation(async (_ws: string, _p: string, stage: string) => {
            if (stage === 'staged') return content('a\n', 'b\n');
            throw new Error('boom');
        });
        await renderDiff({ stage: 'staged' });
        expect(fakes[0].options[0]).toMatchObject({ readOnly: true });
    });
});

describe('WorkingTreeFileDiff — save button, dirty marker, save registration (AC-04)', () => {
    it('shows a dirty marker while edited and clears it after Save', async () => {
        await renderDiff();
        const saveBtn = screen.getByTestId('working-tree-file-diff-save-btn') as HTMLButtonElement;
        expect(saveBtn.disabled).toBe(true);
        expect(screen.queryByTestId('working-tree-file-diff-dirty')).toBeNull();
        act(() => fakes[0].type('b\nedited\n'));
        expect(screen.getByTestId('working-tree-file-diff-dirty')).toBeTruthy();
        expect(saveBtn.disabled).toBe(false);
        await act(async () => { saveBtn.click(); });
        expect(writeBlob).toHaveBeenCalledWith('ws-a', 'src/a.ts', 'b\nedited\n', undefined, 'r1');
        expect(screen.queryByTestId('working-tree-file-diff-dirty')).toBeNull();
    });

    it('a failed Save keeps the buffer dirty and shows the error', async () => {
        writeBlob.mockRejectedValueOnce(new Error('disk full'));
        await renderDiff();
        act(() => fakes[0].type('b\nedited\n'));
        await act(async () => { screen.getByTestId('working-tree-file-diff-save-btn').click(); });
        expect(screen.getByTestId('working-tree-file-diff-dirty')).toBeTruthy();
        expect(screen.getByTestId('working-tree-file-diff-save-error').textContent).toContain('disk full');
    });

    it('reports dirty changes and false on unmount', async () => {
        const onDirtyChange = vi.fn();
        const view = await renderDiff({ onDirtyChange });
        expect(onDirtyChange).toHaveBeenLastCalledWith(false);
        act(() => fakes[0].type('b\nedited\n'));
        expect(onDirtyChange).toHaveBeenLastCalledWith(true);
        view.unmount();
        expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    });

    it('registers a save that writes the edits and resolves true', async () => {
        const onRegisterSave = vi.fn();
        await renderDiff({ onRegisterSave });
        const save = onRegisterSave.mock.calls.filter(([fn]) => fn !== null).pop()?.[0] as () => Promise<boolean>;
        expect(save).toBeTypeOf('function');
        act(() => fakes[0].type('b\nedited\n'));
        let saved = false;
        await act(async () => { saved = await save(); });
        expect(saved).toBe(true);
        expect(writeBlob).toHaveBeenCalledWith('ws-a', 'src/a.ts', 'b\nedited\n', undefined, 'r1');
    });

    it('registered save resolves false when the write fails', async () => {
        writeBlob.mockRejectedValueOnce(new Error('nope'));
        const onRegisterSave = vi.fn();
        await renderDiff({ onRegisterSave });
        const save = onRegisterSave.mock.calls.filter(([fn]) => fn !== null).pop()?.[0] as () => Promise<boolean>;
        act(() => fakes[0].type('b\nedited\n'));
        let saved = true;
        await act(async () => { saved = await save(); });
        expect(saved).toBe(false);
    });

    it('a read-only staged diff shows no Save button and registers no save', async () => {
        clients['ws-a'].git.getWorkingTreeFileContent.mockImplementation(async (_ws: string, _p: string, stage: string) =>
            stage === 'staged' ? content('a\n', 'b\n', { base: { content: 'a\n', ref: 'HEAD', exists: true }, head: { content: 'b\n', ref: 'INDEX', exists: true } })
                : content('b\n', 'c\n'));
        const onRegisterSave = vi.fn();
        await renderDiff({ stage: 'staged', onRegisterSave });
        expect(screen.queryByTestId('working-tree-file-diff-save-btn')).toBeNull();
        expect(onRegisterSave.mock.calls.every(([fn]) => fn === null)).toBe(true);
    });
});

describe('WorkingTreeFileDiff — disk changes while editing (AC-05)', () => {
    const setDisk = (modified: string) =>
        clients['ws-a'].git.getWorkingTreeFileContent.mockResolvedValue(content('a\n', modified));
    async function refresh(view: ReturnType<typeof render>, refreshKey: number) {
        await act(async () => {
            view.rerender(
                <WorkingTreeFileDiff
                    workspaceId="ws-a"
                    filePath="/repo/src/a.ts"
                    repoRoot="/repo"
                    stage="unstaged"
                    createDiffEditor={createDiffEditor}
                    refreshKey={refreshKey}
                />,
            );
        });
        await act(async () => {});
    }
    const latest = () => fakes[fakes.length - 1];

    it('a clean view reloads both sides silently on refresh', async () => {
        const view = await renderDiff({ refreshKey: 0 });
        const diffCalls = clients['ws-a'].git.getWorkingTreeFileDiff.mock.calls.length;
        setDisk('c\n');
        await refresh(view, 1);
        expect(latest().modifiedText).toBe('c\n');
        expect(clients['ws-a'].git.getWorkingTreeFileDiff.mock.calls.length).toBe(diffCalls + 1);
        expect(screen.queryByTestId('working-tree-file-diff-disk-changed')).toBeNull();
        expect(screen.queryByTestId('working-tree-file-diff-loading')).toBeNull();
    });

    it('an unchanged refresh keeps the editor as is', async () => {
        const view = await renderDiff({ refreshKey: 0 });
        const models = fakes[0].models.length;
        await refresh(view, 1);
        expect(fakes).toHaveLength(1);
        expect(fakes[0].models).toHaveLength(models);
    });

    it('never replaces unsaved edits; shows the disk-changed banner instead', async () => {
        const view = await renderDiff({ refreshKey: 0 });
        act(() => fakes[0].type('b\nmine\n'));
        const models = fakes[0].models.length;
        setDisk('c\n');
        await refresh(view, 1);
        expect(screen.getByTestId('working-tree-file-diff-disk-changed').textContent).toContain('File changed on disk');
        expect(fakes).toHaveLength(1);
        expect(fakes[0].models).toHaveLength(models);
        expect(fakes[0].modifiedText).toBe('b\nmine\n');
        expect(screen.getByTestId('working-tree-file-diff-dirty')).toBeTruthy();
    });

    it('a dirty refresh with the disk unchanged shows no banner', async () => {
        const view = await renderDiff({ refreshKey: 0 });
        act(() => fakes[0].type('b\nmine\n'));
        await refresh(view, 1);
        expect(screen.queryByTestId('working-tree-file-diff-disk-changed')).toBeNull();
        expect(fakes[0].modifiedText).toBe('b\nmine\n');
    });

    it('Reload drops the edits and loads the disk file', async () => {
        const view = await renderDiff({ refreshKey: 0 });
        act(() => fakes[0].type('b\nmine\n'));
        setDisk('c\n');
        await refresh(view, 1);
        await act(async () => { screen.getByTestId('working-tree-file-diff-reload-btn').click(); });
        await act(async () => {});
        expect(screen.queryByTestId('working-tree-file-diff-disk-changed')).toBeNull();
        expect(screen.queryByTestId('working-tree-file-diff-dirty')).toBeNull();
        expect(latest().modifiedText).toBe('c\n');
        expect(writeBlob).not.toHaveBeenCalled();
    });

    it('Keep mine dismisses the banner, keeps the edits, and the next save overwrites', async () => {
        const view = await renderDiff({ refreshKey: 0 });
        act(() => fakes[0].type('b\nmine\n'));
        setDisk('c\n');
        await refresh(view, 1);
        act(() => { screen.getByTestId('working-tree-file-diff-keep-mine-btn').click(); });
        expect(screen.queryByTestId('working-tree-file-diff-disk-changed')).toBeNull();
        expect(fakes[0].modifiedText).toBe('b\nmine\n');
        expect(screen.getByTestId('working-tree-file-diff-dirty')).toBeTruthy();
        // The same disk change on a later refresh stays dismissed.
        await refresh(view, 2);
        expect(screen.queryByTestId('working-tree-file-diff-disk-changed')).toBeNull();
        await act(async () => { fakes[0].pressSave(); });
        expect(writeBlob).toHaveBeenCalledWith('ws-a', 'src/a.ts', 'b\nmine\n', undefined, 'r1');
    });

    it('a clean refresh that reverts to the shown text still replaces a saved buffer', async () => {
        const view = await renderDiff({ refreshKey: 0 });
        act(() => fakes[0].type('b\nsaved\n'));
        await act(async () => { fakes[0].pressSave(); });
        // Disk goes back to the text the editor was opened with.
        await refresh(view, 1);
        expect(latest().modifiedText).toBe('b\n');
        expect(screen.queryByTestId('working-tree-file-diff-dirty')).toBeNull();
    });
});

describe('WorkingTreeFileDiff — refresh after save (AC-06)', () => {
    it('a successful save asks the owner to refresh the change list and diff', async () => {
        const onSaved = vi.fn();
        await renderDiff({ onSaved });
        act(() => fakes[0].type('b\nedited\n'));
        await act(async () => { fakes[0].pressSave(); });
        expect(onSaved).toHaveBeenCalledTimes(1);
    });

    it('a staged save also refreshes (the edit moves to the Unstaged list)', async () => {
        clients['ws-a'].git.getWorkingTreeFileContent.mockImplementation(async (_ws: string, _p: string, stage: string) =>
            stage === 'staged'
                ? content('head\n', 'b\n', { head: { content: 'b\n', ref: 'INDEX', exists: true } })
                : content('b\n', 'b\n'));
        const onSaved = vi.fn();
        await renderDiff({ stage: 'staged', onSaved });
        act(() => fakes[0].type('b\nedit\n'));
        await act(async () => { fakes[0].pressSave(); });
        expect(onSaved).toHaveBeenCalledTimes(1);
    });

    it('a failed save, or a save with nothing to write, does not refresh', async () => {
        const onSaved = vi.fn();
        writeBlob.mockRejectedValueOnce(new Error('disk full'));
        await renderDiff({ onSaved });
        await act(async () => { fakes[0].pressSave(); });
        act(() => fakes[0].type('x\n'));
        await act(async () => { fakes[0].pressSave(); });
        expect(writeBlob).toHaveBeenCalledTimes(1);
        expect(onSaved).not.toHaveBeenCalled();
    });

    it('the refresh that follows a save reloads the now-clean view with the saved text', async () => {
        const onSaved = vi.fn();
        const view = await renderDiff({ onSaved, refreshKey: 0 });
        act(() => fakes[0].type('b\nsaved\n'));
        await act(async () => { fakes[0].pressSave(); });
        clients['ws-a'].git.getWorkingTreeFileContent.mockResolvedValue(content('a\n', 'b\nsaved\n'));
        await act(async () => {
            view.rerender(
                <WorkingTreeFileDiff workspaceId="ws-a" filePath="/repo/src/a.ts" repoRoot="/repo" stage="unstaged"
                    createDiffEditor={createDiffEditor} onSaved={onSaved} refreshKey={1} />,
            );
        });
        await act(async () => {});
        expect(screen.queryByTestId('working-tree-file-diff-disk-changed')).toBeNull();
        expect(screen.queryByTestId('working-tree-file-diff-dirty')).toBeNull();
        expect(fakes[fakes.length - 1].modifiedText).toBe('b\nsaved\n');
    });
});

describe('stagedDiskMatchesIndex', () => {
    const staged = (index: string, exists = true) =>
        content('h\n', index, { head: { content: index, ref: 'INDEX', exists } }) as never;
    it('matches only an existing, identical, loadable disk file', () => {
        expect(stagedDiskMatchesIndex(staged('x'), content('x', 'x') as never)).toBe(true);
        expect(stagedDiskMatchesIndex(staged('x'), content('x', 'y') as never)).toBe(false);
        expect(stagedDiskMatchesIndex(staged('x'), null)).toBe(false);
        expect(stagedDiskMatchesIndex(staged('x'), content('x', 'x', { binary: true }) as never)).toBe(false);
        expect(stagedDiskMatchesIndex(staged('x'), content('x', 'x', { tooLarge: true }) as never)).toBe(false);
        // Staged deletion: no index file, so nothing to edit.
        expect(stagedDiskMatchesIndex(staged('', false), content('', '', { head: { content: '', ref: 'WORKTREE', exists: false } }) as never)).toBe(false);
    });
});

describe('WorkingTreeFileDiff — untracked review editing', () => {
    it('retains an unsaved untracked buffer when a refresh reports binary content', async () => {
        clients['ws-a'].git.getWorkingTreeFileContent.mockResolvedValue(content('', 'new\n'));
        const view = await renderDiff({ stage: 'untracked', refreshKey: 0 });
        act(() => fakes[0].type('unsaved text\n'));
        clients['ws-a'].git.getWorkingTreeFileContent.mockResolvedValue(content('', '', { binary: true }));
        await act(async () => { view.rerender(<WorkingTreeFileDiff workspaceId="ws-a" filePath="/repo/src/a.ts" repoRoot="/repo"
            stage="untracked" refreshKey={1} createDiffEditor={createDiffEditor} />); });
        expect(fakes.at(-1)!.modifiedText).toBe('unsaved text\n');
        expect(screen.queryByTestId('preview-pane')).toBeNull();
        expect(screen.getByTestId('working-tree-file-diff-disk-changed')).toBeTruthy();
    });
    it('refuses saving to a remote owner that became unavailable', async () => {
        registerCloneBaseUrls([{ workspaceId: 'ws-a', serverId: 'owner', baseUrl: 'https://owner.test' }]);
        await renderDiff({ attachmentDestinationId: 'remote:owner:ws-a' });
        act(() => fakes[0].type('unsaved text\n'));
        registerCloneBaseUrls([]);
        await act(async () => { fakes[0].pressSave(); });
        expect(writeBlob).not.toHaveBeenCalled();
        expect(screen.getByTestId('working-tree-file-diff-save-error').textContent).toContain('owning server is unavailable');
        expect(fakes.at(-1)!.modifiedText).toBe('unsaved text\n');
    });
    it('saves an untracked all-added comparison on its concrete owner and reports dirty state', async () => {
        registerCloneBaseUrls([{ workspaceId: 'ws-a', serverId: 'owner', baseUrl: 'https://owner.test' }]);
        const onDirtyChange = vi.fn(), onSaved = vi.fn();
        clients['ws-a'].git.getWorkingTreeFileContent.mockResolvedValue(content('', 'new\n'));
        await renderDiff({ stage: 'untracked', attachmentDestinationId: 'remote:owner:ws-a', onDirtyChange, onSaved });
        act(() => fakes[0].type('new\nedited\n'));
        expect(onDirtyChange).toHaveBeenLastCalledWith(true);
        await act(async () => { fakes[0].pressSave(); });
        expect(writeBlob).toHaveBeenCalledWith('ws-a', 'src/a.ts', 'new\nedited\n', 'remote:owner:ws-a', 'r1');
        expect(onDirtyChange).toHaveBeenLastCalledWith(false);
        expect(onSaved).toHaveBeenCalledOnce();
        registerCloneBaseUrls([]);
    });
});
