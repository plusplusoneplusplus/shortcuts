import React, { useRef } from 'react';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
    processGet: vi.fn(),
    prGet: vi.fn(),
    prChecks: vi.fn(),
    prReviewers: vi.fn(),
    bindings: vi.fn(),
    repos: [] as unknown[],
}));

vi.mock('../../src/react/api/cocClient', async importOriginal => ({
    ...(await importOriginal<object>()),
    getSpaCocClient: () => ({ processes: { get: mock.processGet } }),
}));

vi.mock('../../src/react/repos/cloneRegistry', async importOriginal => ({
    ...(await importOriginal<object>()),
    getCocClientForWorkspace: () => ({
        processes: { get: mock.processGet },
        pullRequests: {
            getForOrigin: mock.prGet, listChatBindingsForOrigin: mock.bindings,
            getChecksForOrigin: mock.prChecks, getReviewersForOrigin: mock.prReviewers,
        },
    }),
}));

vi.mock('../../src/react/contexts/ReposContext', () => ({
    useReposOptional: () => ({ repos: mock.repos }),
}));

import { useLinkChips } from '../../src/react/shared/link-chips/LinkChips';
import { clearLinkChipCache, loadLinkChip, readLinkChip, LINK_CHIP_TTL_MS } from '../../src/react/shared/link-chips/linkChipData';

function Host({ html }: { html: string }) {
    const ref = useRef<HTMLDivElement>(null);
    const chips = useLinkChips(ref, html);
    return <><div ref={ref} className="markdown-body" dangerouslySetInnerHTML={{ __html: html }} />{chips}</>;
}

const prDetail = (status: string) => ({
    title: 'Theme switch in the account menu',
    status,
    number: 1264,
    createdAt: new Date(Date.now() - 17 * 60_000).toISOString(),
    author: { displayName: 'octo' },
    diffStats: { additions: 24, deletions: 6, changedFiles: 2 },
});

beforeEach(() => {
    clearLinkChipCache();
    mock.processGet.mockReset();
    mock.prGet.mockReset();
    mock.prChecks.mockReset().mockResolvedValue({ checks: [] });
    mock.prReviewers.mockReset().mockResolvedValue({ reviewers: [] });
    mock.bindings.mockReset();
    mock.repos = [{ workspace: { id: 'ws-1' }, gitInfo: { remoteUrl: 'https://github.com/acme/app.git' } }];
});

afterEach(() => {
    vi.useRealTimers();
});

describe('useLinkChips', () => {
    it('shows a stopped chat as Stopped, not resolved', async () => {
        mock.processGet.mockResolvedValue({ process: { status: 'cancelled', lastEventAt: new Date().toISOString(), metadata: { workspaceId: 'ws-1' } } });
        mock.bindings.mockResolvedValue({ bindings: {} });
        render(<Host html={'<p><a href="#repos/ws-1/chats/t1">Fix toggle</a></p>'} />);
        const link = screen.getByText('Fix toggle').closest('a')!;
        await waitFor(() => expect(link.dataset.linkChipState).toBe('stopped'));
        expect(link.classList.contains('coc-link-chip-resolved')).toBe(false);
    });

    it('marks a resolved chat link and shows its stage card on hover', async () => {
        const at = new Date().toISOString();
        mock.processGet.mockResolvedValue({ process: { status: 'cancelled', lastEventAt: new Date(Date.now() - 60_000).toISOString(), metadata: { workspaceId: 'ws-1', threadResolution: { resolved: true, at } } } });
        mock.bindings.mockResolvedValue({ bindings: {} });
        render(<Host html={'<p><a href="#repos/ws-1/chats/t1">Fix toggle</a></p>'} />);
        const link = screen.getByText('Fix toggle').closest('a')!;
        expect(link.classList.contains('coc-link-chip-chat')).toBe(true);
        await waitFor(() => expect(link.classList.contains('coc-link-chip-resolved')).toBe(true));
        expect(mock.processGet).toHaveBeenCalledWith('t1', { exclude: ['conversation', 'toolCalls'] }, { priority: 'low' });

        fireEvent.mouseEnter(link);
        expect(await screen.findByTestId('link-chip-chat-card', {}, { timeout: 2000 })).toHaveTextContent('Resolved');
    });

    it('counts the chat\'s open PRs in its card', async () => {
        mock.processGet.mockResolvedValue({ process: { status: 'completed', lastEventAt: new Date().toISOString(), metadata: { workspaceId: 'ws-1' } } });
        mock.bindings.mockResolvedValue({ bindings: { '12': { taskId: 't1' } } });
        mock.prGet.mockResolvedValue(prDetail('open'));
        render(<Host html={'<p><a href="#repos/ws-1/chats/t1">Fix toggle</a></p>'} />);
        const link = screen.getByText('Fix toggle').closest('a')!;
        await waitFor(() => expect(mock.processGet).toHaveBeenCalled());
        fireEvent.mouseEnter(link);
        await waitFor(() => expect(screen.getByTestId('link-chip-chat-card')).toHaveTextContent(/Ready for review.*1 open/), { timeout: 2000 });
        expect(mock.bindings).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ taskId: 't1' }));
    });

    it('shortens a bare PR URL and shows the PR card', async () => {
        mock.prGet.mockResolvedValue(prDetail('merged'));
        const url = 'https://github.com/acme/app/pull/1264';
        render(<Host html={`<p><a href="${url}">${url}</a></p>`} />);
        const link = screen.getByText('app #1264').closest('a')!;
        expect(link.classList.contains('coc-link-chip-pr')).toBe(true);
        // The hover card replaces the URL tooltip and hint.
        expect(link.hasAttribute('data-hover-card')).toBe(true);
        expect(link.hasAttribute('title')).toBe(false);
        await waitFor(() => expect(link.dataset.linkChipState).toBe('merged'));
        expect(mock.prGet).toHaveBeenCalledWith(expect.any(String), '1264', { workspaceId: 'ws-1' });

        fireEvent.mouseEnter(link);
        const card = await screen.findByTestId('link-chip-pr-card', {}, { timeout: 2000 });
        expect(card).toHaveTextContent('Theme switch in the account menu');
        expect(card).toHaveTextContent('acme/app #1264');
        expect(card).toHaveTextContent('+24');
        expect(card).toHaveTextContent('2 files');
        expect(card).toHaveTextContent('Merged');
    });

    it('shows an open Azure DevOps PR\'s checks, reviews and merge state on hover', async () => {
        mock.repos = [{ workspace: { id: 'ws-ado' }, gitInfo: { remoteUrl: 'https://dev.azure.com/org/proj/_git/app' } }];
        mock.prGet.mockResolvedValue({
            ...prDetail('open'),
            mergeability: { state: 'blocked' },
            autoMerge: { enabled: true, state: 'armed' },
        });
        mock.prChecks.mockResolvedValue({ checks: [{ id: '1', name: 'build', status: 'failure', source: 'pr-status' }] });
        mock.prReviewers.mockResolvedValue({ reviewers: [
            { identity: { id: 'a', displayName: 'Ana' }, vote: 'approved', isRequired: false },
            { identity: { id: 'b', displayName: 'Bo' }, vote: 'no-vote', isRequired: true },
        ] });
        const url = 'https://dev.azure.com/org/proj/_git/app/pullrequest/77';
        render(<Host html={`<p><a href="${url}">${url}</a></p>`} />);
        const link = screen.getByText('app #77').closest('a')!;
        await waitFor(() => expect(link.dataset.linkChipState).toBe('open'));
        fireEvent.mouseEnter(link);
        const card = await screen.findByTestId('link-chip-pr-card', {}, { timeout: 2000 });
        expect(card).toHaveTextContent('proj/app #77');
        await waitFor(() => expect(screen.getByTestId('pr-card-ci').textContent).toBe('1 check failing'));
        expect(screen.getByTestId('pr-card-review').textContent).toBe('Waiting on required reviewer Bo');
        expect(screen.getByTestId('pr-card-merge').textContent).toBe('Blocked by branch policies · Auto-complete on');
        expect(mock.prReviewers).toHaveBeenCalledWith(expect.any(String), '77', { workspaceId: 'ws-ado' });
    });

    it('shows no status lines for a merged PR', async () => {
        mock.prGet.mockResolvedValue({ ...prDetail('merged'), mergeability: { state: 'mergeable' } });
        render(<Host html={'<p><a href="https://github.com/acme/app/pull/9">PR 9</a></p>'} />);
        const link = screen.getByText('PR 9').closest('a')!;
        await waitFor(() => expect(link.dataset.linkChipState).toBe('merged'));
        fireEvent.mouseEnter(link);
        await screen.findByTestId('link-chip-pr-card', {}, { timeout: 2000 });
        expect(screen.queryByTestId('pr-card-status')).toBeNull();
        expect(mock.prChecks).not.toHaveBeenCalled();
    });

    it('strikes through a closed PR', async () => {
        mock.prGet.mockResolvedValue(prDetail('closed'));
        render(<Host html={'<p><a href="https://github.com/acme/app/pull/5">PR 5</a></p>'} />);
        const link = screen.getByText('PR 5').closest('a')!;
        await waitFor(() => expect(link.classList.contains('coc-link-chip-resolved')).toBe(true));
    });

    it('leaves a PR in an unregistered repo unfetched', async () => {
        render(<Host html={'<p><a href="https://github.com/other/repo/pull/5">PR 5</a></p>'} />);
        const link = screen.getByText('PR 5').closest('a')!;
        expect(link.classList.contains('coc-link-chip-pr')).toBe(true);
        await act(async () => { await Promise.resolve(); });
        expect(mock.prGet).not.toHaveBeenCalled();
    });

    it('leaves ordinary links alone', () => {
        render(<Host html={'<p><a href="https://example.com">site</a></p>'} />);
        const link = screen.getByText('site').closest('a')!;
        expect(link.classList.contains('coc-link-chip')).toBe(false);
        expect(link.hasAttribute('data-hover-card')).toBe(false);
    });
});

describe('link chip cache', () => {
    it('shares in-flight loads and reuses fresh results until the TTL passes', async () => {
        const loader = vi.fn().mockResolvedValue(1);
        loadLinkChip('k', loader, 0);
        loadLinkChip('k', loader, 0);
        expect(loader).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(readLinkChip('k')).toEqual({ status: 'ready', value: 1 }));
        loadLinkChip('k', loader);
        expect(loader).toHaveBeenCalledTimes(1);
        loadLinkChip('k', loader, Date.now() + LINK_CHIP_TTL_MS + 1);
        expect(loader).toHaveBeenCalledTimes(2);
        // A refresh keeps showing the last value.
        expect(readLinkChip('k')).toEqual({ status: 'ready', value: 1 });
    });

    it('remembers failures', async () => {
        const loader = vi.fn().mockRejectedValue(new Error('x'));
        loadLinkChip('e', loader);
        await waitFor(() => expect(readLinkChip('e')).toEqual({ status: 'error' }));
        loadLinkChip('e', loader);
        expect(loader).toHaveBeenCalledTimes(1);
    });
});
