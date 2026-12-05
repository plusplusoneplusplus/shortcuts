/**
 * RepoGroupGitTab — the "Pull all" action: one request for the whole group,
 * a per-repo results popover, and row clicks that switch the member.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

type PullAll = { count: number; running: boolean; onClick: () => void };

vi.mock('../../../../src/server/spa/client/react/features/git/RepoGitTab', () => ({
    RepoGitTab: ({ workspaceId, pullAll }: { workspaceId: string; pullAll?: PullAll }) => (
        <div data-testid="stub-repo-git-tab" data-workspace={workspaceId}>
            {pullAll && (
                <button
                    type="button"
                    data-testid="stub-pull-all"
                    data-count={pullAll.count}
                    data-running={String(pullAll.running)}
                    onClick={pullAll.onClick}
                >
                    pull all
                </button>
            )}
        </div>
    ),
}));

vi.mock('../../../../src/server/spa/client/react/repos/repositoryService', () => ({
    getWorkspaceGitInfoBatch: async () => ({ results: {} }),
    getWorkspaceGitInfo: async () => null,
}));

vi.mock('../../../../src/server/spa/client/react/hooks/useWebSocket', () => ({
    useWebSocket: () => ({ status: 'open' }),
}));

const pullAllSpy = vi.fn();
vi.mock('../../../../src/server/spa/client/react/repos/repoGroupService', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    pullAllRepoGroup: (...args: unknown[]) => pullAllSpy(...args),
}));

import { RepoGroupGitTab } from '../../../../src/server/spa/client/react/repos/RepoGroupGitTab';
import type { RepoGroupMember } from '../../../../src/server/spa/client/react/repos/repoGroupService';

const GROUP_ID = 'group-ml';

function member(id: string, overrides: Partial<RepoGroupMember> = {}): RepoGroupMember {
    return { workspaceId: id, name: id, rootPath: `/r/${id}`, stale: false, readOnly: false, ...overrides };
}

const MEMBERS = [member('vllm'), member('triton'), member('old', { stale: true, staleReason: 'path-missing' })];

beforeEach(() => {
    pullAllSpy.mockReset();
    localStorage.clear();
});

afterEach(() => cleanup());

describe('RepoGroupGitTab pull all', () => {
    it('offers pull all for the healthy members only', () => {
        render(<RepoGroupGitTab workspaceId={GROUP_ID} members={MEMBERS} />);
        expect(screen.getByTestId('stub-pull-all').getAttribute('data-count')).toBe('2');
    });

    it('calls the owning server once and lists one row per repo', async () => {
        let resolve!: (value: unknown) => void;
        pullAllSpy.mockReturnValue(new Promise(r => { resolve = r; }));
        render(<RepoGroupGitTab workspaceId={GROUP_ID} members={MEMBERS} baseUrl="http://remote:4000" />);

        fireEvent.click(screen.getByTestId('stub-pull-all'));
        expect(pullAllSpy).toHaveBeenCalledTimes(1);
        expect(pullAllSpy).toHaveBeenCalledWith(GROUP_ID, 'http://remote:4000');
        expect(screen.getByTestId('stub-pull-all').getAttribute('data-running')).toBe('true');

        resolve({
            results: [
                { workspaceId: 'vllm', name: 'vllm', outcome: 'success', updated: true },
                { workspaceId: 'triton', name: 'triton', outcome: 'skipped-dirty', message: 'dirty' },
                { workspaceId: 'old', outcome: 'skipped-stale', message: 'path-missing' },
            ],
        });

        expect((await screen.findByTestId('repo-group-pull-all-summary')).textContent)
            .toBe('Pull all — 1 updated, 2 skipped');
        const rows = screen.getAllByTestId('repo-group-pull-all-row');
        expect(rows.map(r => [r.getAttribute('data-member'), r.getAttribute('data-outcome')])).toEqual([
            ['vllm', 'success'],
            ['triton', 'skipped-dirty'],
            ['old', 'skipped-stale'],
        ]);
        expect(rows[1].textContent).toContain('uncommitted changes');
        expect((rows[2] as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByTestId('stub-pull-all').getAttribute('data-running')).toBe('false');
    });

    it('switches to the member whose row is clicked, and closes', async () => {
        pullAllSpy.mockResolvedValue({
            results: [
                { workspaceId: 'vllm', outcome: 'success', updated: false },
                { workspaceId: 'triton', outcome: 'failed-conflict', message: 'rolled back' },
            ],
        });
        render(<RepoGroupGitTab workspaceId={GROUP_ID} members={MEMBERS} />);
        expect(screen.getByTestId('stub-repo-git-tab').getAttribute('data-workspace')).toBe('vllm');

        fireEvent.click(screen.getByTestId('stub-pull-all'));
        const rows = await screen.findAllByTestId('repo-group-pull-all-row');
        expect(rows[0].textContent).toContain('already up to date');
        fireEvent.click(rows[1]);
        expect(screen.getByTestId('stub-repo-git-tab').getAttribute('data-workspace')).toBe('triton');

        fireEvent.click(screen.getByTestId('repo-group-pull-all-close'));
        expect(screen.queryByTestId('repo-group-pull-all-results')).toBeNull();
    });

    it('shows a request failure as a failed row', async () => {
        pullAllSpy.mockRejectedValue(new Error('server offline'));
        render(<RepoGroupGitTab workspaceId={GROUP_ID} members={MEMBERS} />);
        fireEvent.click(screen.getByTestId('stub-pull-all'));
        const row = await screen.findByTestId('repo-group-pull-all-row');
        expect(row.getAttribute('data-outcome')).toBe('failed');
        expect(row.textContent).toContain('server offline');
    });
});
