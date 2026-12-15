/**
 * Tests for a thread row's PR state pill in the list: the pill shows the PR's
 * live state even when the row's last message is old, several PRs each show
 * their own state, and a merged PR never resolves the thread by itself.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';

const getForOrigin = vi.fn();
const getChecksForOrigin = vi.fn();
vi.mock('../../../../src/react/repos/cloneRegistry', () => ({
    getCocClientForWorkspace: () => ({ pullRequests: { getForOrigin, getChecksForOrigin } }),
}));
vi.mock('../../../../src/react/contexts/ReposContext', () => ({
    useReposOptional: () => ({ repos: [{ workspace: { id: 'ws1', remoteUrl: 'https://github.com/o/r.git' }, gitInfo: { remoteUrl: 'https://github.com/o/r.git' } }] }),
}));

import { ThreadList, type ThreadItem } from '../../../../src/react/features/projects-shell/ThreadList';
import { clearLinkChipCache } from '../../../../src/react/shared/link-chips/linkChipData';

const url = (n: number) => `https://github.com/o/r/pull/${n}`;
const detail = (n: number, status: string) => ({ id: String(n), number: n, title: `PR ${n}`, status, url: url(n), sourceBranch: 'a', targetBranch: 'main' });
const sandboxRow = (over: Partial<ThreadItem>): ThreadItem => ({
    id: 'sandbox:p', linkId: 'p', title: 'Palette', subtitle: 'PR is still open', state: 'done', activityAt: '2026-12-12T17:00:00', ...over,
});
const groupLabels = () => screen.getAllByTestId('projects-panel-group').map(g => g.querySelector('button')?.textContent ?? '');
const pills = (root: HTMLElement = document.body) => within(root).getAllByTestId('projects-thread-pr-state').map(p => `${p.textContent}:${p.getAttribute('data-source')}`);

describe('ThreadList PR state pill', () => {
    beforeEach(() => {
        clearLinkChipCache();
        getForOrigin.mockReset();
        getChecksForOrigin.mockReset().mockResolvedValue({ checks: [] });
    });

    it('shows Merged beside a stale "PR is still open" preview, and moves the row to Idle, not Resolved', async () => {
        getForOrigin.mockResolvedValue(detail(9, 'merged'));
        render(<ThreadList items={[sandboxRow({ pullRequests: [{ name: 'r', url: url(9), state: 'open' }] })]} taskId={null} actions={{ onOpen: vi.fn() }} />);
        expect(screen.getByTestId('projects-thread-status').textContent).toBe('PR is still open');
        await waitFor(() => expect(pills()).toEqual(['Merged:live']));
        expect(screen.getByTestId('projects-thread-status').textContent).toBe('PR is still open');
        expect(groupLabels()).toEqual(['Idle · 1⌄']);
    });

    it('shows each PR\'s own state and keeps the row in Ready for review while one is still open', async () => {
        getForOrigin.mockImplementation(async (_origin: string, n: string) => detail(Number(n), n === '1' ? 'merged' : n === '2' ? 'closed' : 'open'));
        render(<ThreadList items={[sandboxRow({ pullRequests: [1, 2, 3].map(n => ({ name: 'r', url: url(n), state: 'open' as const })) })]}
            taskId={null} actions={{ onOpen: vi.fn() }} />);
        await waitFor(() => expect(pills()).toEqual(['Merged:live', 'Closed:live', 'Open:live']));
        expect(groupLabels()).toEqual(['Ready for review · 1⌄']);
    });

    it('keeps a working thread in Working when its PR merges', async () => {
        getForOrigin.mockResolvedValue(detail(9, 'merged'));
        render(<ThreadList items={[sandboxRow({ state: 'working', subtitle: 'Opening the PR with gh now', pullRequests: [{ name: 'r', url: url(9), state: 'open' }] })]}
            taskId={null} actions={{ onOpen: vi.fn() }} />);
        await waitFor(() => expect(pills()).toEqual(['Merged:live']));
        expect(groupLabels()).toEqual(['Working · 1⌄']);
    });

    it('shows the last reported state, outlined, when the live read fails', async () => {
        getForOrigin.mockRejectedValue(new Error('offline'));
        render(<ThreadList items={[sandboxRow({ pullRequests: [{ name: 'r', url: url(9), state: 'open' }] })]} taskId={null} actions={{ onOpen: vi.fn() }} />);
        await waitFor(() => expect(screen.getByTestId('projects-thread-pr').getAttribute('aria-label')).toContain('live status unavailable'));
        expect(pills()).toEqual(['Open:stored']);
        expect(groupLabels()).toEqual(['Ready for review · 1⌄']);
    });

    it('shows no PR chip on a row without PRs', () => {
        render(<ThreadList items={[sandboxRow({ subtitle: 'Done' })]} taskId={null} actions={{ onOpen: vi.fn() }} />);
        expect(screen.queryByTestId('projects-thread-pr')).toBeNull();
        expect(screen.queryByTestId('projects-thread-pr-state')).toBeNull();
    });
});
