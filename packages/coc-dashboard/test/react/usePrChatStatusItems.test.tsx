/**
 * @vitest-environment jsdom
 *
 * Runtime tests for usePrChatStatusItems: detection, persisted bindings, detail
 * and checks fetches, retry, smart polling, remote routing, and the detail mappers.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, waitFor, act } from '@testing-library/react';
import React from 'react';
import type { ClientConversationTurn } from '../../src/react/types/dashboard';
import { PR_STATUS_POLL_INTERVAL_MS } from '../../src/react/features/chat/conversation/prStatusFreshness';

const mocks = vi.hoisted(() => ({
    pullRequests: {
        listChatBindingsForOrigin: vi.fn(),
        createChatBindingForOrigin: vi.fn(),
        deleteChatBindingForOrigin: vi.fn(),
        getForOrigin: vi.fn(),
        getReviewersForOrigin: vi.fn(),
        getChecksForOrigin: vi.fn(),
    },
    getCocClientForWorkspace: vi.fn(),
}));

vi.mock('../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ pullRequests: mocks.pullRequests }),
    getSpaCocClientErrorMessage: (err: unknown, fallback: string) =>
        (err instanceof Error && err.message) || fallback,
}));

// The hook routes every workspace-scoped REST call through getCocClientForWorkspace
// so a remote-owned chat resolves the PR against the server that owns it. The
// default maps any workspace to the shared local client; the remote-routing test
// below overrides it to assert a remote workspace never hits the local client.
vi.mock('../../src/react/repos/cloneRegistry', () => ({
    getCocClientForWorkspace: mocks.getCocClientForWorkspace,
}));

import { mapPrDetailToCardPr, parseAutoMerge, parseAuthorIdentity, usePrChatStatusItems, type UsePrChatStatusItemsOptions } from '../../src/react/features/chat/conversation/usePrChatStatusItems';

/** Test harness: shows the hook's rows and wires its actions to buttons. */
function PrRows(options: UsePrChatStatusItemsOptions) {
    const { items, retry, expandChecks, refresh } = usePrChatStatusItems(options);
    return (
        <>
            {items.map(item => (
                <div key={item.key} data-testid={`row-${item.key}`}>
                    <span>{item.pr?.title}</span>
                    <span data-testid="branches">{`${item.pr?.sourceBranch} → ${item.pr?.targetBranch}`}</span>
                    <span data-testid="error">{item.error}</span>
                    {item.checks?.map(check => <span key={check.id} data-testid="check">{`${check.name}: ${check.status}`}</span>)}
                    <button data-testid="retry" onClick={() => retry(item.key)} />
                    <button data-testid="expand-checks" onClick={() => expandChecks(item.key)} />
                </div>
            ))}
            <button data-testid="refresh" onClick={() => refresh()} />
        </>
    );
}

const GH_URL = 'https://github.com/owner/repo/pull/42';
const GH_REMOTE = 'https://github.com/owner/repo';
const GH_ORIGIN = 'gh_owner_repo';

function turnWithPrCreate(url: string, id = 'tc1'): ClientConversationTurn {
    return {
        role: 'assistant',
        content: '',
        timeline: [
            {
                type: 'tool-complete',
                timestamp: '2024-01-01T00:00:00Z',
                toolCall: {
                    id,
                    toolName: 'bash',
                    args: { command: 'gh pr create --fill' },
                    result: `Creating pull request...\n${url}\n`,
                    status: 'completed',
                },
            },
        ],
    };
}

describe('usePrChatStatusItems', () => {
    beforeEach(() => {
        mocks.pullRequests.listChatBindingsForOrigin.mockReset();
        mocks.pullRequests.createChatBindingForOrigin.mockReset();
        mocks.pullRequests.getForOrigin.mockReset();
        mocks.pullRequests.getReviewersForOrigin.mockReset();
        mocks.pullRequests.getChecksForOrigin.mockReset();
        mocks.pullRequests.createChatBindingForOrigin.mockResolvedValue({ prId: '42', taskId: 't1' });
        // Eager reviewers fetch fires on detail-ready, so every test needs a default.
        mocks.pullRequests.getReviewersForOrigin.mockResolvedValue({ reviewers: [] });
        // Eager checks fetch fires on detail-ready, so every test needs a default.
        mocks.pullRequests.getChecksForOrigin.mockResolvedValue({ checks: [] });
        // Default: every workspace resolves to the shared local client.
        mocks.getCocClientForWorkspace.mockReset();
        mocks.getCocClientForWorkspace.mockReturnValue({ pullRequests: mocks.pullRequests });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('AC-01/AC-02: detected PR is unioned, fetched, rendered, and persisted', async () => {
        mocks.pullRequests.listChatBindingsForOrigin.mockResolvedValue({ bindings: {} });
        mocks.pullRequests.getForOrigin.mockResolvedValue({
            number: 42,
            title: 'Add PR status card',
            status: 'open',
            sourceBranch: 'feature/card',
            targetBranch: 'main',
            createdAt: '2024-01-01T00:00:00Z',
            url: GH_URL,
        });

        const { findByText, getByTestId } = render(
            <PrRows turns={[turnWithPrCreate(GH_URL)]} workspaceId="ws1" remoteUrl={GH_REMOTE} taskId="t1" />,
        );

        // Row renders with the fetched title + branches (AC-02 DoD #1).
        await findByText('Add PR status card');
        expect(getByTestId(`row-${GH_ORIGIN}:42`)).toBeTruthy();
        expect(getByTestId('branches').textContent).toContain('feature/card → main');

        // Detail fetched against the detected PR's canonical origin.
        expect(mocks.pullRequests.getForOrigin).toHaveBeenCalledWith(GH_ORIGIN, '42', { workspaceId: 'ws1' });

        // Fresh detection persists a binding so it survives a later reload (AC-01).
        await waitFor(() =>
            expect(mocks.pullRequests.createChatBindingForOrigin).toHaveBeenCalledWith(GH_ORIGIN, '42', 't1', expect.objectContaining({ workspaceId: expect.any(String) })),
        );
    });

    it('reopening a chat paints the last loaded PR at once, then refreshes it silently', async () => {
        mocks.pullRequests.listChatBindingsForOrigin.mockResolvedValue({ bindings: {} });
        mocks.pullRequests.getForOrigin.mockResolvedValue({
            number: 42,
            title: 'Remembered title',
            status: 'open',
            sourceBranch: 'feature/card',
            targetBranch: 'main',
            url: GH_URL,
        });
        const first = render(
            <PrRows turns={[turnWithPrCreate(GH_URL)]} workspaceId="ws1" remoteUrl={GH_REMOTE} taskId="t1" />,
        );
        await first.findByText('Remembered title');
        await waitFor(() => expect(mocks.pullRequests.getChecksForOrigin).toHaveBeenCalledTimes(1));
        first.unmount();

        // The provider is now slow: the reopened chat must not wait for it.
        let resolveDetail: (value: unknown) => void = () => {};
        mocks.pullRequests.getForOrigin.mockReset();
        mocks.pullRequests.getForOrigin.mockReturnValue(new Promise(resolve => { resolveDetail = resolve; }));
        const second = render(
            <PrRows turns={[turnWithPrCreate(GH_URL)]} workspaceId="ws1" remoteUrl={GH_REMOTE} taskId="t1" />,
        );
        await second.findByText('Remembered title');
        await waitFor(() => expect(mocks.pullRequests.getForOrigin).toHaveBeenCalledTimes(1));
        // The background refresh reads through the server cache (no force) and
        // its result replaces the remembered data.
        expect(mocks.pullRequests.getForOrigin).toHaveBeenCalledWith(GH_ORIGIN, '42', { workspaceId: 'ws1' });
        await act(async () => {
            resolveDetail({ number: 42, title: 'Fresh title', status: 'open', sourceBranch: 'feature/card', targetBranch: 'main' });
        });
        await second.findByText('Fresh title');
    });

    it('AC-03: eagerly fetches checks on load, and expanding does not refetch', async () => {
        mocks.pullRequests.listChatBindingsForOrigin.mockResolvedValue({ bindings: {} });
        mocks.pullRequests.getForOrigin.mockResolvedValue({
            number: 42,
            title: 'Add PR status card',
            status: 'open',
            sourceBranch: 'feature/card',
            targetBranch: 'main',
            createdAt: '2024-01-01T00:00:00Z',
            url: GH_URL,
        });
        mocks.pullRequests.getChecksForOrigin.mockResolvedValue({
            checks: [
                { id: 'c1', name: 'build', status: 'success', source: 'check', detailsUrl: 'https://ci/build' },
                { id: 'c2', name: 'unit', status: 'failure', source: 'check' },
                { id: 'c3', name: 'e2e', status: 'pending', source: 'check' },
            ],
        });

        const { findByText, getByTestId, getAllByTestId } = render(
            <PrRows turns={[turnWithPrCreate(GH_URL)]} workspaceId="ws1" remoteUrl={GH_REMOTE} taskId="t1" />,
        );

        await findByText('Add PR status card');

        // Checks are fetched eagerly once the detail is ready — no toggle needed.
        await waitFor(() =>
            expect(mocks.pullRequests.getChecksForOrigin).toHaveBeenCalledWith(GH_ORIGIN, '42', { workspaceId: 'ws1' }),
        );

        await waitFor(() => expect(getAllByTestId('check').map(el => el.textContent)).toEqual([
            'build: success', 'unit: failure', 'e2e: pending',
        ]));

        // Asking for the checks again does not refetch them.
        fireEvent.click(getByTestId('expand-checks'));
        fireEvent.click(getByTestId('expand-checks'));
        expect(mocks.pullRequests.getChecksForOrigin).toHaveBeenCalledTimes(1);
    });

    it('AC-01 DoD #2: a persisted binding alone surfaces the PR on reload (no re-post)', async () => {
        mocks.pullRequests.listChatBindingsForOrigin.mockResolvedValue({
            bindings: { '42': { taskId: 't1', createdAt: '2024-01-01T00:00:00Z' } },
        });
        mocks.pullRequests.getForOrigin.mockResolvedValue({
            number: 42,
            title: 'Persisted PR',
            status: 'merged',
            sourceBranch: 'feature/x',
            targetBranch: 'main',
            mergedAt: '2024-01-02T00:00:00Z',
            createdAt: '2024-01-01T00:00:00Z',
        });

        // No turns → nothing detected; the binding is the only source.
        const { findByText } = render(
            <PrRows turns={[]} workspaceId="ws1" remoteUrl={GH_REMOTE} taskId="t1" />,
        );

        await findByText('Persisted PR');
        expect(mocks.pullRequests.getForOrigin).toHaveBeenCalledWith(GH_ORIGIN, '42', { workspaceId: 'ws1' });
        // Already bound → no upsert.
        expect(mocks.pullRequests.createChatBindingForOrigin).not.toHaveBeenCalled();
    });

    it('AC-02 error state: failed detail fetch shows error + retry, retry recovers', async () => {
        mocks.pullRequests.listChatBindingsForOrigin.mockResolvedValue({ bindings: {} });
        mocks.pullRequests.getForOrigin
            .mockRejectedValueOnce(new Error('network down'))
            .mockResolvedValueOnce({
                number: 42,
                title: 'Recovered PR',
                status: 'open',
                sourceBranch: 'feature/card',
                targetBranch: 'main',
                createdAt: '2024-01-01T00:00:00Z',
            });

        const { findByText, getByTestId } = render(
            <PrRows turns={[turnWithPrCreate(GH_URL)]} workspaceId="ws1" remoteUrl={GH_REMOTE} taskId="t1" />,
        );

        await waitFor(() => expect(getByTestId('error').textContent).toContain('network down'));

        fireEvent.click(getByTestId('retry'));
        await findByText('Recovered PR');
        expect(mocks.pullRequests.getForOrigin).toHaveBeenCalledTimes(2);
    });

    it('AC-05: manual refresh force-refreshes every row, bypassing the cache', async () => {
        mocks.pullRequests.listChatBindingsForOrigin.mockResolvedValue({ bindings: {} });
        mocks.pullRequests.getForOrigin.mockResolvedValue({
            number: 42,
            title: 'Add PR status card',
            status: 'open',
            sourceBranch: 'feature/card',
            targetBranch: 'main',
            createdAt: '2024-01-01T00:00:00Z',
            url: GH_URL,
        });

        const { findByText, getByTestId } = render(
            <PrRows turns={[turnWithPrCreate(GH_URL)]} workspaceId="ws1" remoteUrl={GH_REMOTE} taskId="t1" />,
        );

        await findByText('Add PR status card');
        // Initial load is not forced.
        expect(mocks.pullRequests.getForOrigin).toHaveBeenCalledTimes(1);
        expect(mocks.pullRequests.getForOrigin).toHaveBeenLastCalledWith(GH_ORIGIN, '42', { workspaceId: 'ws1' });

        fireEvent.click(getByTestId('refresh'));

        // Manual refresh re-fetches with force=true to bypass the server cache.
        await waitFor(() => expect(mocks.pullRequests.getForOrigin).toHaveBeenCalledTimes(2));
        expect(mocks.pullRequests.getForOrigin).toHaveBeenLastCalledWith(GH_ORIGIN, '42', { workspaceId: 'ws1', force: true });
        // The row content survives the refresh (no skeleton flash).
        expect(getByTestId('branches').textContent).toContain('feature/card → main');
    });

    it('AC-05: a pending PR auto-polls then stops once it merges', async () => {
        vi.useFakeTimers();
        try {
            mocks.pullRequests.listChatBindingsForOrigin.mockResolvedValue({ bindings: {} });
            mocks.pullRequests.getForOrigin
                .mockResolvedValueOnce({
                    number: 42,
                    title: 'Pending PR',
                    status: 'open',
                    sourceBranch: 'feature/card',
                    targetBranch: 'main',
                    createdAt: '2024-01-01T00:00:00Z',
                    url: GH_URL,
                    // submit-commits-as-pr arms auto-merge → the poll predicate is active.
                    autoMerge: { enabled: true, state: 'armed', mergeMethod: 'squash' },
                })
                .mockResolvedValue({
                    number: 42,
                    title: 'Pending PR',
                    status: 'merged',
                    sourceBranch: 'feature/card',
                    targetBranch: 'main',
                    mergedAt: '2024-01-02T00:00:00Z',
                    createdAt: '2024-01-01T00:00:00Z',
                    url: GH_URL,
                    autoMerge: { enabled: true, state: 'armed', mergeMethod: 'squash' },
                });

            render(
                <PrRows turns={[turnWithPrCreate(GH_URL)]} workspaceId="ws1" remoteUrl={GH_REMOTE} taskId="t1" />,
            );

            // Flush the initial bindings + detail fetch.
            await act(async () => { await vi.advanceTimersByTimeAsync(0); });
            expect(mocks.pullRequests.getForOrigin).toHaveBeenCalledTimes(1);

            // One poll interval → a forced re-fetch, which now reports a merge.
            await act(async () => { await vi.advanceTimersByTimeAsync(PR_STATUS_POLL_INTERVAL_MS); });
            expect(mocks.pullRequests.getForOrigin).toHaveBeenCalledTimes(2);
            expect(mocks.pullRequests.getForOrigin).toHaveBeenLastCalledWith(GH_ORIGIN, '42', { workspaceId: 'ws1', force: true });

            // Now terminal → polling stops; further time advances do not re-fetch.
            await act(async () => { await vi.advanceTimersByTimeAsync(PR_STATUS_POLL_INTERVAL_MS * 3); });
            expect(mocks.pullRequests.getForOrigin).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('AC-05: eager-loaded pending checks keep a never-expanded PR polling', async () => {
        vi.useFakeTimers();
        try {
            mocks.pullRequests.listChatBindingsForOrigin.mockResolvedValue({ bindings: {} });
            mocks.pullRequests.getForOrigin.mockResolvedValue({
                number: 42,
                title: 'Pending checks PR',
                status: 'open',
                sourceBranch: 'feature/card',
                targetBranch: 'main',
                createdAt: '2024-01-01T00:00:00Z',
                url: GH_URL,
                // No auto-merge — only the eager-loaded pending check keeps it active.
            });
            mocks.pullRequests.getChecksForOrigin.mockResolvedValue({
                checks: [{ id: 'c1', name: 'e2e', status: 'pending', source: 'check' }],
            });

            render(
                <PrRows turns={[turnWithPrCreate(GH_URL)]} workspaceId="ws1" remoteUrl={GH_REMOTE} taskId="t1" />,
            );

            // Flush the initial bindings + detail + eager-checks fetches.
            await act(async () => { await vi.advanceTimersByTimeAsync(0); });
            expect(mocks.pullRequests.getForOrigin).toHaveBeenCalledTimes(1);
            // Checks were loaded eagerly even though the row was never expanded.
            expect(mocks.pullRequests.getChecksForOrigin).toHaveBeenCalledWith(GH_ORIGIN, '42', { workspaceId: 'ws1' });

            // The pending check keeps the smart poll active → a forced re-fetch.
            await act(async () => { await vi.advanceTimersByTimeAsync(PR_STATUS_POLL_INTERVAL_MS); });
            expect(mocks.pullRequests.getForOrigin).toHaveBeenCalledTimes(2);
            expect(mocks.pullRequests.getForOrigin).toHaveBeenLastCalledWith(GH_ORIGIN, '42', { workspaceId: 'ws1', force: true });
        } finally {
            vi.useRealTimers();
        }
    });

    it('empty: no detection and no bindings shows no rows', async () => {
        mocks.pullRequests.listChatBindingsForOrigin.mockResolvedValue({ bindings: {} });
        const { container } = render(
            <PrRows turns={[]} workspaceId="ws1" remoteUrl={GH_REMOTE} taskId="t1" />,
        );
        await waitFor(() => expect(mocks.pullRequests.listChatBindingsForOrigin).toHaveBeenCalled());
        expect(container.querySelector('[data-testid^="row-"]')).toBeNull();
        expect(mocks.pullRequests.getForOrigin).not.toHaveBeenCalled();
    });

    it('AC-03: defers the bindings round-trip past the synchronous mount', async () => {
        vi.useFakeTimers();
        try {
            mocks.pullRequests.listChatBindingsForOrigin.mockResolvedValue({ bindings: {} });
            // Empty turns → no detected PRs → no detail fetch; isolates the
            // bindings probe itself for the deferral assertion.
            render(
                <PrRows turns={[]} workspaceId="ws1" remoteUrl={GH_REMOTE} taskId="t1" />,
            );
            // The bindings probe is non-critical chrome: it must NOT fire during
            // the synchronous mount/effect commit — it is deferred to browser
            // idle so the conversation paints first.
            expect(mocks.pullRequests.listChatBindingsForOrigin).not.toHaveBeenCalled();
            // Once the browser idles (macrotask fallback in jsdom), it loads.
            await act(async () => { await vi.advanceTimersByTimeAsync(0); });
            expect(mocks.pullRequests.listChatBindingsForOrigin).toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it('regression: a remote workspace routes through getCocClientForWorkspace, never the local client', async () => {
        // A remote-owned chat: the workspace id only resolves on its remote server.
        // Resolving it against the local client 404s with "Repo <ws> not found".
        const REMOTE_WS = 'ws-xjvuoc';
        const remotePullRequests = {
            listChatBindingsForOrigin: vi.fn().mockResolvedValue({ bindings: {} }),
            createChatBindingForOrigin: vi.fn().mockResolvedValue({ prId: '42', taskId: 't1' }),
            getForOrigin: vi.fn().mockResolvedValue({
                number: 42,
                title: 'Remote PR',
                status: 'open',
                sourceBranch: 'feature/card',
                targetBranch: 'main',
                createdAt: '2024-01-01T00:00:00Z',
                url: GH_URL,
            }),
            getReviewersForOrigin: vi.fn().mockResolvedValue({ reviewers: [] }),
            getChecksForOrigin: vi.fn().mockResolvedValue({ checks: [] }),
        };
        mocks.getCocClientForWorkspace.mockImplementation((wsId: string) =>
            wsId === REMOTE_WS ? { pullRequests: remotePullRequests } : { pullRequests: mocks.pullRequests },
        );

        const { findByText } = render(
            <PrRows turns={[turnWithPrCreate(GH_URL)]} workspaceId={REMOTE_WS} remoteUrl={GH_REMOTE} taskId="t1" />,
        );

        await findByText('Remote PR');

        // Routed to the workspace's owning (remote) server, keyed by its id.
        expect(mocks.getCocClientForWorkspace).toHaveBeenCalledWith(REMOTE_WS);
        expect(remotePullRequests.getForOrigin).toHaveBeenCalledWith(GH_ORIGIN, '42', { workspaceId: REMOTE_WS });
        expect(remotePullRequests.getReviewersForOrigin).toHaveBeenCalledWith(GH_ORIGIN, '42', { workspaceId: REMOTE_WS });
        // The default local client is never used for a remote workspace.
        expect(mocks.pullRequests.getForOrigin).not.toHaveBeenCalled();
        expect(mocks.pullRequests.listChatBindingsForOrigin).not.toHaveBeenCalled();
    });
});

describe('mapPrDetailToCardPr', () => {
    it('maps a canonical PR detail to the card subset', () => {
        const pr = mapPrDetailToCardPr({
            number: 7,
            title: 'A PR',
            status: 'merged',
            sourceBranch: 'feat',
            targetBranch: 'main',
            mergedAt: '2024-01-02T00:00:00Z',
            url: 'https://example/pr/7',
        });
        expect(pr).toEqual({
            number: 7,
            title: 'A PR',
            status: 'merged',
            sourceBranch: 'feat',
            targetBranch: 'main',
            mergedAt: '2024-01-02T00:00:00Z',
            closedAt: undefined,
            url: 'https://example/pr/7',
        });
    });

    it('returns undefined for non-objects or payloads missing title/status', () => {
        expect(mapPrDetailToCardPr(null)).toBeUndefined();
        expect(mapPrDetailToCardPr('nope')).toBeUndefined();
        expect(mapPrDetailToCardPr({ title: 'no status' })).toBeUndefined();
        expect(mapPrDetailToCardPr({ status: 'open' })).toBeUndefined();
    });

    it('defaults missing branch fields to empty strings', () => {
        const pr = mapPrDetailToCardPr({ title: 'T', status: 'open' });
        expect(pr).toMatchObject({ title: 'T', status: 'open', sourceBranch: '', targetBranch: '' });
    });

    it('extracts the canonical auto-merge payload (AC-04)', () => {
        const pr = mapPrDetailToCardPr({
            title: 'T',
            status: 'open',
            autoMerge: {
                enabled: true,
                state: 'armed',
                mergeMethod: 'squash',
                enabledBy: { id: 'u1', displayName: 'Carol' },
                blockedReason: undefined,
            },
        });
        expect(pr?.autoMerge).toEqual({
            enabled: true,
            state: 'armed',
            mergeMethod: 'squash',
            enabledBy: { displayName: 'Carol' },
            blockedReason: undefined,
        });
    });

    it('leaves auto-merge undefined when the detail omits it', () => {
        const pr = mapPrDetailToCardPr({ title: 'T', status: 'open' });
        expect(pr?.autoMerge).toBeUndefined();
    });

    it('maps the PR author identity (AC-01)', () => {
        const pr = mapPrDetailToCardPr({
            title: 'T',
            status: 'open',
            author: { id: 'u1', displayName: 'Alice Doe', email: 'alice@example.com' },
        });
        expect(pr?.author).toEqual({
            id: 'u1',
            displayName: 'Alice Doe',
            email: 'alice@example.com',
            avatarUrl: undefined,
        });
    });

    it('leaves author undefined when the detail omits it', () => {
        const pr = mapPrDetailToCardPr({ title: 'T', status: 'open' });
        expect(pr?.author).toBeUndefined();
    });
});

describe('parseAuthorIdentity', () => {
    it('returns undefined for non-objects or empty identities', () => {
        expect(parseAuthorIdentity(undefined)).toBeUndefined();
        expect(parseAuthorIdentity(null)).toBeUndefined();
        expect(parseAuthorIdentity('nope')).toBeUndefined();
        // No usable identity field → omit (no placeholder).
        expect(parseAuthorIdentity({ avatarUrl: 'https://img' })).toBeUndefined();
    });

    it('keeps only the recognized identity fields', () => {
        expect(parseAuthorIdentity({ id: 7, displayName: 'Bob', email: 'bob@x.io', avatarUrl: 'a', extra: 'drop' })).toEqual({
            id: 7,
            displayName: 'Bob',
            email: 'bob@x.io',
            avatarUrl: 'a',
        });
    });

    it('retains an identity that carries only an email or only an id', () => {
        expect(parseAuthorIdentity({ email: 'only@mail.com' })).toEqual({
            id: undefined,
            displayName: undefined,
            email: 'only@mail.com',
            avatarUrl: undefined,
        });
        expect(parseAuthorIdentity({ id: 42 })).toMatchObject({ id: 42 });
    });
});

describe('parseAutoMerge', () => {
    it('returns undefined for non-objects or payloads missing state', () => {
        expect(parseAutoMerge(undefined)).toBeUndefined();
        expect(parseAutoMerge(null)).toBeUndefined();
        expect(parseAutoMerge('nope')).toBeUndefined();
        expect(parseAutoMerge({ enabled: true })).toBeUndefined();
    });

    it('maps a blocked auto-merge, narrowing enabledBy to displayName', () => {
        expect(
            parseAutoMerge({
                enabled: true,
                state: 'blocked',
                blockedReason: 'conflicts',
                enabledBy: { id: 'u2', displayName: 'Dana', email: 'd@x.io' },
            }),
        ).toEqual({
            enabled: true,
            state: 'blocked',
            blockedReason: 'conflicts',
            mergeMethod: undefined,
            enabledBy: { displayName: 'Dana' },
        });
    });

    it('treats a missing/false enabled flag and absent enabledBy gracefully', () => {
        expect(parseAutoMerge({ state: 'not-enabled' })).toEqual({
            enabled: false,
            state: 'not-enabled',
            blockedReason: undefined,
            mergeMethod: undefined,
            enabledBy: undefined,
        });
    });
});
