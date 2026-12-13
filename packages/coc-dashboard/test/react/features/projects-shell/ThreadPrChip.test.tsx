/**
 * Tests for a thread row's PR chip: the CI line it shows, and loading the
 * PR's state and checks through the repo whose remote is the PR's.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const getForOrigin = vi.fn();
const getChecksForOrigin = vi.fn();
vi.mock('../../../../src/react/repos/cloneRegistry', () => ({
    getCocClientForWorkspace: () => ({ pullRequests: { getForOrigin, getChecksForOrigin } }),
}));
vi.mock('../../../../src/react/contexts/ReposContext', () => ({
    useReposOptional: () => ({ repos: [{ workspace: { id: 'ws1', remoteUrl: 'https://github.com/o/r.git' }, gitInfo: { remoteUrl: 'https://github.com/o/r.git' } }] }),
}));

import { ThreadPrChip, ThreadPrList, ciLabel, prRepoLabel, splitMergedPrs, type ThreadPrEntry } from '../../../../src/react/features/projects-shell/ThreadPrChip';
import { clearLinkChipCache } from '../../../../src/react/shared/link-chips/linkChipData';

const summary = (over: Partial<Record<string, number>>) => ({ total: 0, passing: 0, failing: 0, pending: 0, skipped: 0, warning: 0, cancelled: 0, unknown: 0, ...over });

describe('ciLabel', () => {
    it('puts failures first, then running, then passing', () => {
        expect(ciLabel(summary({ total: 3, failing: 1, pending: 1, passing: 1 }))).toEqual({ text: '1 check failing', tone: 'fail' });
        expect(ciLabel(summary({ total: 3, failing: 2, passing: 1 }))?.text).toBe('2 checks failing');
        expect(ciLabel(summary({ total: 2, pending: 1, passing: 1 }))).toEqual({ text: 'Checks running', tone: 'running' });
        expect(ciLabel(summary({ total: 2, passing: 2 }))).toEqual({ text: 'Checks passing', tone: 'pass' });
    });

    it('shows nothing without checks, or with only skipped ones', () => {
        expect(ciLabel(null)).toBeNull();
        expect(ciLabel(summary({}))).toBeNull();
        expect(ciLabel(summary({ total: 1, skipped: 1 }))).toBeNull();
    });
});

describe('ThreadPrChip', () => {
    beforeEach(() => {
        clearLinkChipCache();
        getForOrigin.mockReset();
        getChecksForOrigin.mockReset();
    });

    it('loads a bound PR\'s state and CI by workspace and number', async () => {
        getForOrigin.mockResolvedValue({ id: '9', number: 9, title: 'Fix it', status: 'open', url: 'https://github.com/o/r/pull/9', sourceBranch: 'a', targetBranch: 'main' });
        getChecksForOrigin.mockResolvedValue({ checks: [{ id: '1', name: 'ci', status: 'running', source: 'github-checks' }] });
        render(<ThreadPrChip pr={{ workspaceId: 'ws1', number: '9' }} />);
        await waitFor(() => expect(screen.getByTestId('projects-thread-pr-ci').textContent).toBe('Checks running'));
        const chip = screen.getByTestId('projects-thread-pr');
        expect(chip.getAttribute('data-state')).toBe('open');
        expect(chip.getAttribute('href')).toBe('https://github.com/o/r/pull/9');
        expect(getForOrigin).toHaveBeenCalledWith(expect.any(String), '9', { workspaceId: 'ws1' });
    });

    it('hides CI once the PR is merged', async () => {
        getForOrigin.mockResolvedValue({ id: '9', number: 9, title: 'Fix it', status: 'merged', url: 'https://github.com/o/r/pull/9', sourceBranch: 'a', targetBranch: 'main' });
        getChecksForOrigin.mockResolvedValue({ checks: [{ id: '1', name: 'ci', status: 'failure', source: 'github-checks' }] });
        render(<ThreadPrChip pr={{ workspaceId: 'ws1', number: '9' }} />);
        await waitFor(() => expect(screen.getByTestId('projects-thread-pr').getAttribute('data-state')).toBe('merged'));
        expect(screen.queryByTestId('projects-thread-pr-ci')).toBeNull();
    });

    it('stays a plain link when the PR\'s repo is not registered', () => {
        render(<ThreadPrChip pr={{ url: 'https://github.com/other/repo/pull/3', name: 'other' }} />);
        const chip = screen.getByTestId('projects-thread-pr');
        expect(chip.textContent).toBe('#3');
        expect(chip.getAttribute('data-state')).toBe('');
        expect(getForOrigin).not.toHaveBeenCalled();
    });

    it('shows a sandbox PR\'s stored state when live detail is unavailable', () => {
        render(<ThreadPrChip pr={{ url: 'https://github.com/other/repo/pull/4', name: 'other', state: 'merged' }} />);
        const chip = screen.getByTestId('projects-thread-pr');
        expect(chip.getAttribute('data-state')).toBe('merged');
        expect(chip.getAttribute('title')).toBe('other #4 · Merged');
        expect(screen.queryByTestId('projects-thread-pr-ci')).toBeNull();
    });
});

describe('splitMergedPrs', () => {
    const e = (key: string, state?: 'open' | 'merged' | 'closed', live?: 'merged'): ThreadPrEntry => ({
        key, ref: { url: `https://github.com/o/r/pull/${key}`, ...(state ? { state } : {}) },
        data: live ? { title: key, state: live, checks: null } : null,
    });

    it('folds two or more merged PRs into one group and keeps the rest as chips', () => {
        const { chips, merged } = splitMergedPrs([e('1', 'merged'), e('2', 'open'), e('3', 'open', 'merged'), e('4', 'closed')]);
        expect(chips.map(c => c.key)).toEqual(['2', '4']);
        expect(merged.map(m => m.key)).toEqual(['1', '3']);
    });

    it('leaves a single merged PR as its own chip', () => {
        const { chips, merged } = splitMergedPrs([e('1', 'merged'), e('2', 'open')]);
        expect(chips.map(c => c.key)).toEqual(['1', '2']);
        expect(merged).toEqual([]);
    });
});

describe('prRepoLabel', () => {
    it('names the owner/repo, or the ADO project/repo', () => {
        expect(prRepoLabel('https://github.com/plusplusoneplusplus/messaging-sdk/pull/7')).toBe('plusplusoneplusplus/messaging-sdk');
        expect(prRepoLabel('https://dev.azure.com/org/proj/_git/repo/pullrequest/5')).toBe('proj/repo');
        expect(prRepoLabel(undefined, 'shortcuts')).toBe('shortcuts');
    });
});

describe('ThreadPrList', () => {
    beforeEach(() => {
        clearLinkChipCache();
        getForOrigin.mockReset();
        getChecksForOrigin.mockReset();
    });

    it('shows "N merged" with a list of the merged PRs, open PRs keep their chips', async () => {
        getForOrigin.mockImplementation(async (_origin: string, n: string) => ({
            id: n, number: Number(n), title: `PR ${n}`, status: n === '9' ? 'open' : 'merged', url: `https://github.com/o/r/pull/${n}`,
            sourceBranch: 'a', targetBranch: 'main', diffStats: { additions: 100 + Number(n), deletions: Number(n), changedFiles: 1 },
        }));
        getChecksForOrigin.mockResolvedValue({ checks: [] });
        render(<ThreadPrList prs={['9', '7', '6'].map(n => ({ key: n, ref: { url: `https://github.com/o/r/pull/${n}`, name: 'r' } }))} />);
        await waitFor(() => expect(screen.getByTestId('projects-thread-merged-prs').textContent).toBe('2 merged'));
        expect(screen.getAllByTestId('projects-thread-pr').map(c => c.textContent)).toEqual(['#9']);

        fireEvent.click(screen.getByTestId('projects-thread-merged-prs'));
        const rows = screen.getAllByTestId('projects-thread-merged-pr');
        expect(rows).toHaveLength(2);
        expect(rows[0].getAttribute('href')).toBe('https://github.com/o/r/pull/7');
        expect(rows[0].textContent).toContain('PR 7');
        expect(rows[0].textContent).toContain('Merged');
        expect(rows[0].textContent).toContain('o/r');
        expect(rows[0].textContent).toContain('#7');
        expect(rows[0].textContent).toContain('+107');
        expect(rows[0].textContent).toContain('−7');

        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByTestId('projects-thread-merged-prs-list')).toBeNull();
    });
});
