/** Discard All always asks first; discarding or deleting one file asks on touch screens only. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({ run: vi.fn(), read: vi.fn(), client: {} }));

vi.mock('../../src/react/repos/cloneRouting', () => ({ useCocClient: () => h.client }));
vi.mock('../../src/react/features/git/hooks/useFilesViewMode', () => ({
    useFilesViewMode: () => ({ mode: 'flat', setMode: vi.fn() }),
}));
vi.mock('../../src/react/features/git/gitService', async importOriginal => ({
    ...await importOriginal<object>(), gitService: () => ({ run: h.run }),
}));
vi.mock('../../src/react/features/git/gitModels', async importOriginal => ({
    ...await importOriginal<object>(), readWorkingTree: h.read,
}));
vi.mock('../../src/react/api/comments', () => ({ commentsApi: () => ({ listAll: () => Promise.resolve([]) }) }));

import { WorkingTree } from '../../src/react/features/git/working-tree/WorkingTree';

const change = (name: string, stage: 'unstaged' | 'untracked') => ({
    filePath: `/repo/${name}`, status: stage === 'untracked' ? '?' : 'M', stage, repositoryRoot: '/repo', repositoryName: 'repo',
});

type Action = [string, string, string, object];
const fileActions: Action[] = [
    ['discard', 'discard-btn-/repo/src/a.ts', 'src/a.ts', { case: 'discard', value: { paths: ['/repo/src/a.ts'] } }],
    ['delete', 'delete-btn-/repo/new.ts', 'new.ts', { case: 'deleteUntracked', value: { paths: ['/repo/new.ts'] } }],
];
const discardAll: Action = ['discard all', 'working-tree-discard-all', 'all changes', { case: 'discardAll', value: {} }];
const asking: [string, boolean, ...Action][] = [
    ...[...fileActions, discardAll].map((action): [string, boolean, ...Action] => ['on touch', true, ...action]),
    ['with a mouse', false, ...discardAll],
];

async function renderTree(touch: boolean) {
    vi.stubGlobal('matchMedia', (query: string) => ({
        matches: touch && query === '(hover: none)', media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }));
    render(<WorkingTree workspaceId="ws-1" />);
    await screen.findByTestId('working-tree-discard-all');
    // The untracked section starts collapsed and opens itself once it has files. Wait for that: the first
    // <button> in the section is its "stage all" button (the header is a div), so clicking it staged files.
    await screen.findByTestId('delete-btn-/repo/new.ts');
}

describe('WorkingTree loss confirmation', () => {
    beforeEach(() => {
        h.run.mockReset().mockResolvedValue({ success: true, errors: [] });
        h.read.mockReset().mockResolvedValue({ changes: [change('src/a.ts', 'unstaged'), change('new.ts', 'untracked')] });
    });
    afterEach(() => vi.unstubAllGlobals());

    it.each(asking)('asks before $2 $0, and only runs it on a yes', async (_input, touch, _name, testId, names, op) => {
        await renderTree(touch);
        fireEvent.click(screen.getByTestId(testId));
        expect(document.getElementById('git-discard-confirm-dialog')!.textContent).toContain(names);
        fireEvent.click(screen.getByText('Cancel'));
        expect(document.getElementById('git-discard-confirm-dialog')).toBeNull();
        expect(h.run).not.toHaveBeenCalled();

        fireEvent.click(screen.getByTestId(testId));
        fireEvent.click(screen.getByTestId('git-discard-confirm-btn'));
        await waitFor(() => expect(h.run).toHaveBeenCalledExactlyOnceWith({ repoId: 'ws-1', op }));
        expect(document.getElementById('git-discard-confirm-dialog')).toBeNull();
    });

    it.each(fileActions)('runs %s of one file at once with a mouse', async (_name, testId, _names, op) => {
        await renderTree(false);
        fireEvent.click(screen.getByTestId(testId));
        await waitFor(() => expect(h.run).toHaveBeenCalledExactlyOnceWith({ repoId: 'ws-1', op }));
        expect(document.getElementById('git-discard-confirm-dialog')).toBeNull();
    });
});
