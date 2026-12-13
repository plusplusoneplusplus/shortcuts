/**
 * Tests for a thread row's PR chip: the CI line it shows, and loading the
 * PR's state and checks through the repo whose remote is the PR's.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const getForOrigin = vi.fn();
const getChecksForOrigin = vi.fn();
vi.mock('../../../../src/react/repos/cloneRegistry', () => ({
    getCocClientForWorkspace: () => ({ pullRequests: { getForOrigin, getChecksForOrigin } }),
}));
vi.mock('../../../../src/react/contexts/ReposContext', () => ({
    useReposOptional: () => ({ repos: [{ workspace: { id: 'ws1', remoteUrl: 'https://github.com/o/r.git' }, gitInfo: { remoteUrl: 'https://github.com/o/r.git' } }] }),
}));

import { ThreadPrChip, ciLabel } from '../../../../src/react/features/projects-shell/ThreadPrChip';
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
