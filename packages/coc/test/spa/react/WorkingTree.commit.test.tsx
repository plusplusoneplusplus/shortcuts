/**
 * WorkingTree "Commit…" button: enabled only with changes, opens the AI commit
 * dialog with the smart-commit scope, and on success closes the dialog and
 * refreshes the working tree and the parent git data.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const h = vi.hoisted(() => {
    const git = {
        getWorkingTreeChanges: vi.fn(),
        listDiffComments: vi.fn(),
        generateCommitMessage: vi.fn(),
        commitWorkingTree: vi.fn(),
        stageFiles: vi.fn(),
        unstageFiles: vi.fn(),
        discardAllChanges: vi.fn(),
        stageFile: vi.fn(),
        unstageFile: vi.fn(),
        deleteUntrackedFile: vi.fn(),
    };
    // Stable client so WorkingTree's fetch effect does not loop.
    return { git, client: { git } };
});

vi.mock('../../../src/server/spa/client/react/repos/cloneRouting', () => ({
    useCocClient: () => h.client,
}));
vi.mock('../../../src/server/spa/client/react/features/git/hooks/useFilesViewMode', () => ({
    useFilesViewMode: () => ({ mode: 'flat', setMode: vi.fn() }),
}));

import { WorkingTree } from '../../../src/server/spa/client/react/features/git/working-tree/WorkingTree';

function change(name: string, stage: 'staged' | 'unstaged' | 'untracked') {
    return {
        filePath: `/repo/${name}`,
        status: stage === 'untracked' ? '?' : 'M',
        stage,
        repositoryRoot: '/repo',
        repositoryName: 'repo',
    };
}

const commitBtn = () => screen.getByTestId('working-tree-commit-btn') as HTMLButtonElement;

describe('WorkingTree Commit… button', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        h.git.listDiffComments.mockResolvedValue({ comments: [] });
        h.git.generateCommitMessage.mockResolvedValue({ message: 'feat(x): add y\n\nWhy.', mode: 'all', fileCount: 2 });
        h.git.commitWorkingTree.mockResolvedValue({ hash: 'abc1234', mode: 'all', fileCount: 2 });
    });

    it('is enabled when the working tree has changes', async () => {
        h.git.getWorkingTreeChanges.mockResolvedValue({ changes: [change('a.ts', 'unstaged')] });
        render(<WorkingTree workspaceId="ws-1" />);
        await waitFor(() => expect(commitBtn().disabled).toBe(false));
    });

    it('is not actionable when there are no changes', async () => {
        // A clean tree hides the section entirely, so the button is absent.
        h.git.getWorkingTreeChanges.mockResolvedValue({ changes: [], untrackedTotal: 0 });
        render(<WorkingTree workspaceId="ws-1" />);
        await waitFor(() => expect(screen.queryByTestId('working-tree-loading')).toBeNull());
        const btn = screen.queryByTestId('working-tree-commit-btn') as HTMLButtonElement | null;
        expect(btn === null || btn.disabled).toBe(true);
    });

    it('opens the dialog with staged-only scope when files are staged', async () => {
        const user = userEvent.setup();
        let resolveGen!: (v: unknown) => void;
        h.git.generateCommitMessage.mockReturnValue(new Promise(res => { resolveGen = res; }));
        h.git.getWorkingTreeChanges.mockResolvedValue({
            changes: [change('a.ts', 'staged'), change('b.ts', 'unstaged'), change('c.ts', 'untracked')],
        });
        render(<WorkingTree workspaceId="ws-1" />);
        await waitFor(() => expect(commitBtn().disabled).toBe(false));

        await user.click(commitBtn());
        expect(screen.getByTestId('commit-scope').textContent).toContain('1 file you staged');
        expect(h.git.generateCommitMessage).toHaveBeenCalledWith('ws-1');
        resolveGen({ message: 'fix: a', mode: 'staged', fileCount: 1 });
        await waitFor(() => expect((screen.getByTestId('commit-message-textarea') as HTMLTextAreaElement).value).toBe('fix: a'));
    });

    it('commits, closes the dialog, and refreshes on success', async () => {
        const user = userEvent.setup();
        const onRefresh = vi.fn();
        h.git.getWorkingTreeChanges
            .mockResolvedValueOnce({ changes: [change('a.ts', 'unstaged'), change('b.ts', 'untracked')] })
            .mockResolvedValue({ changes: [] });
        render(<WorkingTree workspaceId="ws-1" onRefresh={onRefresh} />);
        await waitFor(() => expect(commitBtn().disabled).toBe(false));

        await user.click(commitBtn());
        expect(screen.getByTestId('commit-scope').textContent).toContain('all 2 files');
        await waitFor(() => expect((screen.getByTestId('commit-message-textarea') as HTMLTextAreaElement).value).toContain('feat(x)'));
        await user.click(screen.getByTestId('commit-message-commit-btn'));

        await waitFor(() => expect(screen.queryByTestId('commit-message-modal')).toBeNull());
        expect(h.git.commitWorkingTree).toHaveBeenCalledWith('ws-1', 'feat(x): add y\n\nWhy.');
        expect(onRefresh).toHaveBeenCalled();
        expect(h.git.getWorkingTreeChanges).toHaveBeenCalledTimes(2);
    });

    it('keeps the dialog open when the commit fails', async () => {
        const user = userEvent.setup();
        h.git.commitWorkingTree.mockRejectedValue(new Error('nothing to commit'));
        h.git.getWorkingTreeChanges.mockResolvedValue({ changes: [change('a.ts', 'unstaged')] });
        render(<WorkingTree workspaceId="ws-1" />);
        await waitFor(() => expect(commitBtn().disabled).toBe(false));

        await user.click(commitBtn());
        await waitFor(() => expect((screen.getByTestId('commit-message-commit-btn') as HTMLButtonElement).disabled).toBe(false));
        await user.click(screen.getByTestId('commit-message-commit-btn'));

        expect((await screen.findByTestId('commit-message-commit-error')).textContent).toContain('nothing to commit');
        expect(screen.getByTestId('commit-message-modal')).toBeTruthy();
    });
});
