/**
 * Tests for ReposContext provider and useRepos hook.
 *
 * ReposContext depends on AppContext, QueueContext, and WebSocket hooks.
 * We mock those dependencies so the context logic can be tested in isolation.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import { useRef, useLayoutEffect, type ReactNode } from 'react';
import { create } from '@bufbuild/protobuf';
import { RepoGitSchema } from '@plusplusoneplusplus/coc-api';
import { groupKey, groupReposByRemote } from '../../../src/react/repos/repoGrouping';

// Mock heavy dependencies before importing the context
const webSocketMock = vi.hoisted(() => ({
    options: null as { onMessage: (message: any) => void; onConnect?: () => void } | null,
    connect: vi.fn(),
    disconnect: vi.fn(),
}));
const groupBadgeMocks = vi.hoisted(() => ({ enabled: false, getRepoGroupChats: vi.fn() }));
vi.mock('../../../src/react/repos/repoGitRead', async importOriginal => {
    const actual = await importOriginal<typeof import('../../../src/react/repos/repoGitRead')>();
    return { ...actual, listRepoGit: vi.fn(actual.listRepoGit) };
});

vi.mock('../../../src/react/hooks/feature-flags/useRepoGroupAggregatedChatsEnabled', () => ({
    useRepoGroupAggregatedChatsEnabled: () => groupBadgeMocks.enabled,
}));
vi.mock('../../../src/react/repos/repoGroupService', () => ({
    getRepoGroupChats: groupBadgeMocks.getRepoGroupChats,
}));
vi.mock('../../../src/react/hooks/useWebSocket', () => ({
    useWebSocket: vi.fn((options: { onMessage: (message: any) => void; onConnect?: () => void }) => {
        webSocketMock.options = options;
        return { connect: webSocketMock.connect, disconnect: webSocketMock.disconnect };
    }),
}));
vi.mock('../../../src/react/features/chat/hooks/useUnseenChat', () => ({
    computeUnseenCount: vi.fn(() => 0),
}));
vi.mock('../../../src/react/hooks/preferences/seenStateApi', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/react/hooks/preferences/seenStateApi')>(),
    fetchUnseenCount: vi.fn().mockResolvedValue(0),
}));

const repositoryServiceMocks = vi.hoisted(() => ({
    getWorkspaceGitInfo: vi.fn(),
    getWorkspaceSummary: vi.fn(),
    listProcessSummaries: vi.fn(),
    listQueueRepos: vi.fn(),
    listWorkspaces: vi.fn(),
    planCounts: {} as Record<string, number>,
}));

vi.mock('../../../src/react/repos/repositoryService', () => ({
    ...repositoryServiceMocks,
    // ReposContext lists workspaces with their Plans counts in one call; the
    // tests drive the rows through listWorkspaces and the counts through planCounts.
    listWorkspacesWithPlanCounts: vi.fn(async () => ({
        workspaces: await repositoryServiceMocks.listWorkspaces(),
        planCounts: repositoryServiceMocks.planCounts,
    })),
}));

// Stub only aggregateRemoteWorkspaces so the test controls the remote workspaces
// deterministically (no live remote servers). The real isRemoteWorkspace /
// tagRemoteWorkspaces are preserved — ReposContext's AC-08 write/restore logic
// relies on the genuine remote marker shape.
const firstReads = vi.hoisted(() => ({
    probeHealth: vi.fn(),
    configLoaded: true,
    retryRuntimeConfig: vi.fn(async () => { firstReads.configLoaded = true; }),
}));
vi.mock('../../../src/react/repos/serverProbe', () => ({ probeHealth: firstReads.probeHealth }));
vi.mock('../../../src/react/utils/config', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../src/react/utils/config')>()),
    runtimeConfigLoaded: () => firstReads.configLoaded,
    retryRuntimeConfig: firstReads.retryRuntimeConfig,
}));
const aggregateRemoteWorkspacesMock = vi.hoisted(() => vi.fn());
const probeRemoteServerMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/react/repos/remoteWorkspaceAggregation', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/react/repos/remoteWorkspaceAggregation')>();
    return { ...actual, aggregateRemoteWorkspaces: aggregateRemoteWorkspacesMock, probeRemoteServer: probeRemoteServerMock };
});

import { ReposProvider, useRepos } from '../../../src/react/contexts/ReposContext';
import { AppProvider, useApp } from '../../../src/react/contexts/AppContext';
import { QueueProvider, useQueue } from '../../../src/react/contexts/QueueContext';
import { tagRemoteWorkspaces, type AggregatedRemoteWorkspaces } from '../../../src/react/repos/remoteWorkspaceAggregation';
import {
    _resetRemoteSelectionForTests,
    loadPersistedRemoteSelection,
    persistRemoteSelection,
} from '../../../src/react/repos/remoteSelectionPersistence';
import {
    _resetLocalWorkspaceForTests,
    loadPersistedLocalWorkspaceSelection,
    persistLocalWorkspaceSelection,
} from '../../../src/react/repos/lastLocalWorkspacePersistence';
import {
    buildRemoteCloneKey,
    getWorkspaceSelectionId,
    legacyPathOnlyWorkspaceIdForRootPath,
} from '../../../src/react/repos/cloneIdentity';
import { getCocClientFor } from '../../../src/react/api/cocClient';
import { emitServerChange, emitServerConnected } from '../../helpers/server-changes';
import { emitChatChange } from '../../helpers/chat-changes';
import { fetchUnseenCount, patchSeenState, deleteSeenEntry } from '../../../src/react/hooks/preferences/seenStateApi';
import { listRepoGit } from '../../../src/react/repos/repoGitRead';
import { fetchBadgeCounts } from '../../../src/react/api/badgeCounts';
import { holdBackgroundReads, releaseBackgroundReads } from '../../../src/react/api/backgroundReads';

afterEach(() => {
    vi.clearAllMocks();
});

import { getDashboardTopology } from '../../../src/react/shared/dashboard-discovery/topology';

const makeWorkspace = (id: string, name = id) => ({
    id,
    name,
    rootPath: `/repos/${id}`,
    virtual: false,
});

const serverAnswer = (identity?: string) => ({ ...(identity === undefined ? {} : { identity }) });

/**
 * The page-origin server's ServerService.GetServer fake: the page-origin
 * client's fetch answers GetServer with `{ server: await serverGet(...) }`.
 */
type ServerGet = (options?: { signal?: AbortSignal }) => Promise<{ identity?: string }>;
let serverGetFake: ReturnType<typeof vi.fn<ServerGet>>;
const healthGet = () => serverGetFake;
function fakeGetServer(): void {
    serverGetFake = vi.fn<ServerGet>().mockResolvedValue(serverAnswer());
    const options = (getCocClientFor() as unknown as { options: { fetch?: typeof fetch & { inner?: typeof fetch } } }).options;
    const inner = options.fetch?.inner ?? options.fetch;
    const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/rpc/coc.v1.ServerService/GetServer')) {
            const server = await serverGetFake({ signal: init?.signal ?? undefined });
            return new Response(JSON.stringify({ server }), { headers: { 'content-type': 'application/json' } });
        }
        return (inner ?? globalThis.fetch)(input, init);
    }) as typeof fetch & { inner?: typeof fetch };
    wrapped.inner = inner;
    options.fetch = wrapped;
}

function makeWorkspacesResponse(workspaces: any[]) {
    return { workspaces };
}

function emptyAggregate(): AggregatedRemoteWorkspaces {
    return { sources: [], workspaces: [], gitInfo: {}, warnings: [] };
}

/**
 * Build an aggregate with a single online remote workspace, tagged with the real
 * marker. `baseUrl` is varied across "reloads" to exercise port reassignment.
 */
function remoteAggregate(serverId: string, baseUrl: string, wsId: string, wsName = wsId): AggregatedRemoteWorkspaces {
    const tagged = tagRemoteWorkspaces(
        { id: serverId, label: serverId },
        baseUrl,
        [{ id: wsId, name: wsName, rootPath: `/repos/${wsId}` }],
        false,
        { connection: 'online' },
    );
    return { sources: [], workspaces: tagged, gitInfo: {}, warnings: [] };
}

function Wrapper({ children }: { children: ReactNode }) {
    return (
        <AppProvider>
            <QueueProvider>
                {children}
            </QueueProvider>
        </AppProvider>
    );
}

function ReposConsumer() {
    const { repos, loading, remoteWarnings, refreshUnseenCounts } = useRepos();
    if (loading) return <div data-testid="loading">Loading</div>;
    return (
        <ul>
            {repos.map(r => (
                <li key={r.workspace.id} data-testid={`repo-${r.workspace.id}`}>
                    {r.workspace.name}
                </li>
            ))}
            {repos.length === 0 && <li data-testid="empty">empty</li>}
            <li data-testid="has-refresh">{typeof refreshUnseenCounts}</li>
            <li data-testid="remote-warnings">{(remoteWarnings ?? []).join('|')}</li>
        </ul>
    );
}

function RepoStatsConsumer() {
    const { repos, loading } = useRepos();
    const repo = repos[0];
    if (loading || !repo) return <div data-testid="loading">Loading</div>;
    return <div data-testid="repo-stats">{repo.stats.running}/{repo.stats.success}/{repo.stats.failed}</div>;
}

function GitStatusConsumer() {
    const { repos } = useRepos();
    return <div data-testid="git-status">{JSON.stringify(Object.fromEntries(repos.map(repo => [
        getWorkspaceSelectionId(repo.workspace),
        { branch: repo.gitInfo?.branch, loading: repo.gitInfoLoading },
    ])))}</div>;
}

function TaskCountConsumer() {
    const { repos, loading } = useRepos();
    if (loading || repos.length === 0) return <div data-testid="loading">Loading</div>;
    return <div data-testid="task-counts">{repos.map(r => `${r.workspace.id}:${r.taskCount}`).join(',')}</div>;
}

function AttentionConsumer() {
    const { badgeCounts, badgePartial, unseenCounts } = useRepos();
    return <div data-testid="attention">{JSON.stringify({ badgeCounts, badgePartial, unseenCounts })}</div>;
}

function ProviderWithConsumer() {
    return (
        <Wrapper>
            <ReposProvider>
                <ReposConsumer />
            </ReposProvider>
        </Wrapper>
    );
}

/**
 * Helper that pre-selects a repo via dispatch before ReposProvider mounts,
 * then renders ReposConsumer showing the current selectedRepoId.
 */
function ProviderWithPreselectedRepo({ repoId }: { repoId: string }) {
    return (
        <Wrapper>
            <PreSelector repoId={repoId}>
                <ReposProvider>
                    <SelectedRepoConsumer />
                </ReposProvider>
            </PreSelector>
        </Wrapper>
    );
}

function PreSelector({ repoId, children }: { repoId: string; children: ReactNode }) {
    const { dispatch } = useApp();
    const dispatched = useRef(false);
    useLayoutEffect(() => {
        if (!dispatched.current) {
            dispatched.current = true;
            dispatch({ type: 'SET_SELECTED_REPO', id: repoId });
        }
    }, [repoId, dispatch]);
    return <>{children}</>;
}

function SelectedRepoConsumer() {
    const { repos, loading } = useRepos();
    const { state } = useApp();
    return (
        <div>
            <div data-testid="selected-repo">{state.selectedRepoId ?? 'none'}</div>
            <div data-testid="last-workspace">{state.lastWorkspaceRepoId ?? 'none'}</div>
            <div data-testid="repo-loading">{String(loading)}</div>
            {repos.map(r => (
                <div key={r.workspace.id} data-testid={`repo-${r.workspace.id}`}>{r.workspace.name}</div>
            ))}
        </div>
    );
}

// Ralph attention counts go over ChatService RPCs; the test shim routes them to
// a `client.workspaces.ralphAttention` fake when one is set.
function fakeRalphAttention(client: { workspaces: unknown }) {
    const fn = vi.fn();
    (client.workspaces as Record<string, unknown>).ralphAttention = fn;
    return fn;
}

describe('ReposContext', () => {
    beforeEach(() => {
        vi.mocked(listRepoGit).mockReset();
        groupBadgeMocks.enabled = false;
        groupBadgeMocks.getRepoGroupChats.mockReset();
        fakeGetServer();
        fakeRalphAttention(getCocClientFor()).mockResolvedValue({ count: 0 });
        vi.mocked(fetchUnseenCount).mockResolvedValue(0);
        webSocketMock.options = null;
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([]);
        repositoryServiceMocks.planCounts = {};
        repositoryServiceMocks.listProcessSummaries.mockResolvedValue({ summaries: [], total: 0, limit: 5000, offset: 0 });
        repositoryServiceMocks.getWorkspaceSummary.mockResolvedValue({ tasks: null });
        repositoryServiceMocks.getWorkspaceGitInfo.mockResolvedValue({ branch: null, dirty: false, isGitRepo: false, remoteUrl: null });
        repositoryServiceMocks.listQueueRepos.mockResolvedValue({ repos: [] });
        // Default: no remote workspaces (classic flow). Overridden per AC-08 test.
        aggregateRemoteWorkspacesMock.mockResolvedValue(emptyAggregate());
        _resetRemoteSelectionForTests();
        _resetLocalWorkspaceForTests();
        window.history.replaceState(null, '', '/');
    });

    it('publishes the selected owner and full dashboard topology, then clears it on unmount', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('local')]);
        const aggregate = remoteAggregate('remote-server', 'http://localhost:5000', 'remote-workspace');
        aggregate.groupWorkspaces = tagRemoteWorkspaces(
            { id: 'offline-server', label: 'Offline', kind: 'devtunnel', serverIdentity: 'cached-identity' },
            'http://localhost:6000', [{ ...makeWorkspace('group-g'), virtual: true }], true,
        );
        aggregateRemoteWorkspacesMock.mockResolvedValue(aggregate);
        const { unmount } = render(<ProviderWithPreselectedRepo repoId="local" />);
        await waitFor(() => expect(getDashboardTopology().routes).toHaveLength(3));
        expect(getDashboardTopology().selectedRef).toBe('local');
        expect(getDashboardTopology().routes).toContainEqual(expect.objectContaining({
            row: expect.objectContaining({ workspaceId: 'group-g', serverIdentity: 'cached-identity', online: false, serverKind: 'devtunnel' }),
        }));
        unmount();
        expect(getDashboardTopology().routes).toEqual([]);
        expect(getDashboardTopology().selectedRef).toBeNull();
    });

    it('observes page-origin identity separately from remote rows and publishes repo/group identities', async () => {
        let release!: (value: { identity?: string }) => void;
        const health = vi.mocked(healthGet()).mockImplementationOnce(() =>
            new Promise(resolve => { release = resolve; }));
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([
            makeWorkspace('local'), { ...makeWorkspace('group-g'), virtual: true },
        ]);
        const aggregate = remoteAggregate('remote-server', 'http://localhost:5000', 'remote-workspace');
        aggregate.workspaces[0].remote.serverIdentity = 'remote-identity';
        aggregateRemoteWorkspacesMock.mockResolvedValue(aggregate);
        const { unmount } = render(<ProviderWithPreselectedRepo repoId="local" />);
        await waitFor(() => expect(getDashboardTopology().routes).toHaveLength(3));
        expect(getDashboardTopology().routes.find(route => route.row.workspaceId === 'local')?.row)
            .not.toHaveProperty('serverIdentity');
        const revision = getDashboardTopology().revision;
        await act(async () => release(serverAnswer('origin-identity')));
        expect(getDashboardTopology().revision).not.toBe(revision);
        expect(getDashboardTopology().routes.filter(route => !route.baseUrl).map(route => route.row.serverIdentity))
            .toEqual(['origin-identity', 'origin-identity']);
        expect(getDashboardTopology().routes.find(route => route.baseUrl)?.row.serverIdentity).toBe('remote-identity');
        expect(health).toHaveBeenCalledTimes(1);
        unmount();
    });

    it('revokes old identity on reconnect and rejects superseded and disposed health observations', async () => {
        const pending: { signal: AbortSignal; release: (value: { identity?: string }) => void }[] = [];
        vi.mocked(healthGet()).mockImplementation(options =>
            new Promise(resolve => pending.push({ signal: options!.signal!, release: resolve })));
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('local')]);
        const { unmount } = render(<ProviderWithPreselectedRepo repoId="local" />);
        await waitFor(() => expect(pending).toHaveLength(1));
        await act(async () => pending[0].release(serverAnswer('initial')));
        expect(getDashboardTopology().routes[0].row.serverIdentity).toBe('initial');
        act(() => webSocketMock.options!.onConnect!());
        expect(pending).toHaveLength(2);
        expect(getDashboardTopology().routes[0].row).not.toHaveProperty('serverIdentity');
        act(() => webSocketMock.options!.onConnect!());
        expect(pending[1].signal.aborted).toBe(true);
        await act(async () => pending[2].release(serverAnswer('replacement')));
        await act(async () => pending[1].release(serverAnswer('stale')));
        expect(getDashboardTopology().routes[0].row.serverIdentity).toBe('replacement');
        act(() => webSocketMock.options!.onConnect!());
        unmount();
        expect(pending[3].signal.aborted).toBe(true);
        await act(async () => pending[3].release(serverAnswer('disposed')));
        expect(getDashboardTopology().routes).toEqual([]);
    });

    it.each([undefined, '', '   ', 'x'.repeat(513)])('keeps unidentified page-origin health %j unknown', async identity => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.mocked(healthGet()).mockResolvedValue(serverAnswer(identity));
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('local')]);
        const { unmount } = render(<ProviderWithPreselectedRepo repoId="local" />);
        await waitFor(() => expect(getDashboardTopology().routes).toHaveLength(1));
        expect(getDashboardTopology().routes[0].row).not.toHaveProperty('serverIdentity');
        // An empty identity reads as none on the wire; only a present, invalid one warns.
        if (identity) expect(warn).toHaveBeenCalledWith('Could not observe dashboard page-origin identity: invalid identity');
        unmount();
        warn.mockRestore();
    });

    it('keeps page-origin ownership unknown after a failed reconnect without exposing error details', async () => {
        vi.mocked(healthGet()).mockResolvedValueOnce(serverAnswer('initial'))
            .mockRejectedValueOnce(new Error('private transport details'));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('local')]);
        const { unmount } = render(<ProviderWithPreselectedRepo repoId="local" />);
        await waitFor(() => expect(getDashboardTopology().routes[0]?.row.serverIdentity).toBe('initial'));
        await act(async () => {
            webSocketMock.options!.onConnect!();
        });
        expect(getDashboardTopology().routes[0].row).not.toHaveProperty('serverIdentity');
        expect(warn).toHaveBeenCalledWith('Could not observe dashboard page-origin identity');
        expect(JSON.stringify(warn.mock.calls)).not.toContain('private transport details');
        unmount();
        warn.mockRestore();
    });

    it('bounds page-origin observation and rejects a late response even when fetch ignores cancellation', async () => {
        vi.useFakeTimers();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        let release!: (value: { identity?: string }) => void;
        const health = vi.mocked(healthGet()).mockImplementationOnce(() =>
            new Promise(resolve => { release = resolve; }));
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('local')]);
        const { unmount } = render(<ProviderWithPreselectedRepo repoId="local" />);
        try {
            await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
            expect(health.mock.calls[0][0]!.signal!.aborted).toBe(true);
            await act(async () => release(serverAnswer('late')));
            expect(getDashboardTopology().routes[0].row).not.toHaveProperty('serverIdentity');
            expect(warn).toHaveBeenCalledWith('Could not observe dashboard page-origin identity: timed out');
            expect(warn).toHaveBeenCalledTimes(1);
        } finally {
            unmount();
            vi.useRealTimers();
            warn.mockRestore();
        }
    });

    it('clears the health deadline after successful observation', async () => {
        vi.useFakeTimers();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const health = vi.mocked(healthGet()).mockResolvedValue(serverAnswer('origin'));
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('local')]);
        const { unmount } = render(<ProviderWithPreselectedRepo repoId="local" />);
        try {
            await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
            expect(getDashboardTopology().routes[0].row.serverIdentity).toBe('origin');
            expect(health).toHaveBeenCalledTimes(1);
            expect(warn).not.toHaveBeenCalled();
        } finally {
            unmount();
            vi.useRealTimers();
            warn.mockRestore();
        }
    });

    it('seeds page-origin queue stats without matching a remote repository by its mirrored root path', async () => {
        const baseUrl = 'https://owner.example';
        const aggregate = remoteAggregate('owner', baseUrl, 'remote-id');
        aggregateRemoteWorkspacesMock.mockResolvedValue(aggregate);
        fakeRalphAttention(getCocClientFor(baseUrl)).mockResolvedValue({ count: 0 });
        repositoryServiceMocks.listQueueRepos.mockResolvedValue({ repos: [{
            repoId: 'local-only', rootPath: aggregate.workspaces[0].rootPath,
            runningCount: 1, queuedCount: 0, isPaused: true,
        }] });
        let queue: ReturnType<typeof useQueue>;
        function Probe() { queue = useQueue(); return null; }
        render(<Wrapper><ReposProvider><Probe /></ReposProvider></Wrapper>);
        await waitFor(() => expect(queue.state.repoQueueMap['local-only']?.stats.running).toBe(1));
        expect(queue.state.repoQueueMap['remote-id']).toBeUndefined();
    });

    it('publishes eligible group unread across concrete servers and refreshes member read/membership changes without a group view', async () => {
        groupBadgeMocks.enabled = true;
        const groupId = 'group-shared';
        const remoteKey = buildRemoteCloneKey('srv-1', groupId);
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([{ ...makeWorkspace(groupId), virtual: true }]);
        const remoteGroups = tagRemoteWorkspaces({ id: 'srv-1', label: 'Remote' }, 'https://owner.test',
            [{ id: groupId, name: 'Shared', rootPath: '/repos/group' }], false, { connection: 'online' });
        aggregateRemoteWorkspacesMock.mockResolvedValue({ ...emptyAggregate(), groupWorkspaces: remoteGroups });
        let localUnread = 3;
        let members = ['ws-a', 'ws-b'];
        groupBadgeMocks.getRepoGroupChats.mockImplementation(async (_id, _query, baseUrl) => ({
            groupId, membershipKey: members.join(','), running: [], queued: [], history: [], hasMore: false,
            sources: [
                { workspaceId: groupId, role: 'group', available: true },
                ...members.map(workspaceId => ({ workspaceId, role: 'member', available: true })),
            ],
            counts: { total: 20, running: 0, queued: 0, history: 20, byOwner: {},
                unread: baseUrl ? 7 : localUnread, partial: false },
        }));
        render(<Wrapper><ReposProvider><AttentionConsumer /></ReposProvider></Wrapper>);
        const counts = () => JSON.parse(screen.getByTestId('attention').textContent!);
        await waitFor(() => expect(counts().badgeCounts).toMatchObject({ [groupId]: 3, [remoteKey]: 7 }));
        expect(counts().badgePartial).toMatchObject({ [groupId]: false, [remoteKey]: false });
        expect(groupBadgeMocks.getRepoGroupChats.mock.calls.every(call => call[1].limit === 1 && !call[1].q)).toBe(true);
        const calls = groupBadgeMocks.getRepoGroupChats.mock.calls.length;
        await act(async () => window.dispatchEvent(new CustomEvent('coc-group-chat-seen', {
            detail: { workspaceId: 'ws-a', baseUrl: 'https://wrong.test' },
        })));
        expect(groupBadgeMocks.getRepoGroupChats).toHaveBeenCalledTimes(calls);
        localUnread = 2;
        await act(async () => window.dispatchEvent(new CustomEvent('coc-group-chat-seen', {
            detail: { workspaceId: 'ws-a' },
        })));
        await waitFor(() => expect(counts().badgeCounts[groupId]).toBe(2));
        expect(counts().badgeCounts[remoteKey]).toBe(7);
        members = ['ws-a'];
        localUnread = 1;
        await act(async () => emitServerChange('repos', [groupId], [], ''));
        await waitFor(() => expect(counts().badgeCounts[groupId]).toBe(1));
        aggregateRemoteWorkspacesMock.mockResolvedValue({
            ...emptyAggregate(), groupWorkspaces: remoteGroups.map(workspace => ({
                ...workspace, remote: { ...workspace.remote, offline: true, connection: 'offline' },
            })),
        });
        await act(async () => emitServerChange('repos', [], [], ''));
        await waitFor(() => expect(counts().badgePartial[remoteKey]).toBe(true));
        expect(counts().badgeCounts).toMatchObject({ [groupId]: 1, [remoteKey]: 7 });
        expect(groupBadgeMocks.getRepoGroupChats.mock.calls.filter(call => call[2] === 'https://owner.test')).toHaveLength(1);
    });

    it('does not load group badge feeds with the aggregate gate disabled', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([{ ...makeWorkspace('group-shared'), virtual: true }]);
        render(<Wrapper><ReposProvider><AttentionConsumer /></ReposProvider></Wrapper>);
        await waitFor(() => expect(repositoryServiceMocks.listWorkspaces).toHaveBeenCalled());
        expect(groupBadgeMocks.getRepoGroupChats).not.toHaveBeenCalled();
    });

    it('marks a group unread badge partial when its owner cannot supply unread counts', async () => {
        groupBadgeMocks.enabled = true;
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([{ ...makeWorkspace('group-unknown'), virtual: true }]);
        groupBadgeMocks.getRepoGroupChats.mockResolvedValue({
            groupId: 'group-unknown', membershipKey: 'm1', running: [], queued: [], history: [], hasMore: false,
            sources: [{ workspaceId: 'group-unknown', role: 'group', available: true }],
            counts: { total: 0, running: 0, queued: 0, history: 0, byOwner: {}, partial: false },
        });
        render(<Wrapper><ReposProvider><AttentionConsumer /></ReposProvider></Wrapper>);
        await waitFor(() => expect(groupBadgeMocks.getRepoGroupChats).toHaveBeenCalled());
        const value = JSON.parse(screen.getByTestId('attention').textContent!);
        expect(value.badgeCounts['group-unknown']).toBe(0);
        expect(value.badgePartial['group-unknown']).toBe(true);
    });

    it('shows awaiting-input attention after reload and clears it on answer or stop independently of unread', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('ws-1')]);
        vi.mocked(fetchUnseenCount).mockResolvedValueOnce(2);
        const attention = vi.mocked((getCocClientFor().workspaces as unknown as { ralphAttention: () => Promise<unknown> }).ralphAttention);
        attention.mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
        render(<Wrapper><ReposProvider><AttentionConsumer /></ReposProvider></Wrapper>);
        await waitFor(() => expect(JSON.parse(screen.getByTestId('attention').textContent!).badgeCounts['ws-1']).toBe(3));
        expect(JSON.parse(screen.getByTestId('attention').textContent!).unseenCounts['ws-1']).toBe(2);
        await act(async () => emitServerChange('ralph', ['ws-1'], [], ''));
        await waitFor(() => expect(JSON.parse(screen.getByTestId('attention').textContent!).badgeCounts['ws-1']).toBe(2));
        attention.mockResolvedValue({ count: 1 });
        await act(async () => emitServerChange('ralph', ['ws-1'], [], ''));
        await waitFor(() => expect(JSON.parse(screen.getByTestId('attention').textContent!).badgeCounts['ws-1']).toBe(3));
        attention.mockResolvedValue({ count: 0 });
        await act(async () => emitServerChange('ralph', ['ws-1'], [], ''));
        await waitFor(() => expect(JSON.parse(screen.getByTestId('attention').textContent!).badgeCounts['ws-1']).toBe(2));
    });

    it('takes each repo\'s Plans count from the workspace list instead of reading every task tree', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('ws-1'), makeWorkspace('ws-2')]);
        repositoryServiceMocks.planCounts = { 'ws-1': 4 };
        render(<Wrapper><ReposProvider><TaskCountConsumer /></ReposProvider></Wrapper>);
        await waitFor(() => expect(screen.getByTestId('task-counts').textContent).toBe('ws-1:4,ws-2:0'));
    });

    it('loads page-load badges with one batched call per server instead of per-repo calls', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('ws-1'), makeWorkspace('ws-2')]);
        vi.mocked(fetchBadgeCounts).mockResolvedValueOnce(new Map([
            ['ws-1', { unread: 2, ralphAwaitingInput: 1 }],
            ['ws-2', { unread: 0, ralphAwaitingInput: 0 }],
        ]));
        const attention = vi.mocked((getCocClientFor().workspaces as unknown as { ralphAttention: () => Promise<unknown> }).ralphAttention);
        render(<Wrapper><ReposProvider><AttentionConsumer /></ReposProvider></Wrapper>);
        await waitFor(() => expect(JSON.parse(screen.getByTestId('attention').textContent!).badgeCounts['ws-1']).toBe(3));
        expect(vi.mocked(fetchBadgeCounts)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(fetchBadgeCounts)).toHaveBeenCalledWith(undefined, ['ws-1', 'ws-2']);
        expect(fetchUnseenCount).not.toHaveBeenCalled();
        expect(attention).not.toHaveBeenCalled();
    });

    describe('one server with 13 repos', () => {
        const remoteUrl = 'http://127.0.0.1:4100';
        const names = Array.from({ length: 13 }, (_, i) => `r${i}`);
        const manyRepos = () => {
            const aggregate = remoteAggregate('srv-13', remoteUrl, names[0]);
            aggregate.workspaces = tagRemoteWorkspaces(
                { id: 'srv-13', label: 'srv-13' }, remoteUrl,
                names.map(id => ({ id, name: id, rootPath: `/repos/${id}` })), false, { connection: 'online' },
            );
            aggregateRemoteWorkspacesMock.mockResolvedValue(aggregate);
        };
        const batchFake = () => {
            const batch = vi.fn(async (ids: string[]) => Object.fromEntries(ids.map(id => [id, id === 'r4' ? 2 : 0])));
            (getCocClientFor(remoteUrl).workspaces as unknown as Record<string, unknown>).ralphAttentionBatch = batch;
            return batch;
        };

        it('refreshes ralph attention with one request for the server and gives the badge to the right repo', async () => {
            repositoryServiceMocks.listWorkspaces.mockResolvedValue([]);
            manyRepos();
            vi.mocked(fetchBadgeCounts).mockResolvedValueOnce(new Map());
            const batch = batchFake();
            const perRepo = fakeRalphAttention(getCocClientFor(remoteUrl)).mockResolvedValue({ count: 0 });
            render(<Wrapper><ReposProvider><AttentionConsumer /></ReposProvider></Wrapper>);
            await waitFor(() => expect(fetchBadgeCounts).toHaveBeenCalled());
            await act(async () => emitServerChange('ralph', [], [], remoteUrl));
            await waitFor(() => expect(batch).toHaveBeenCalledTimes(1));
            expect(batch.mock.calls[0][0]).toEqual(names);
            const badges = () => JSON.parse(screen.getByTestId('attention').textContent!).badgeCounts;
            await waitFor(() => expect(badges()[buildRemoteCloneKey('srv-13', 'r4')]).toBe(2));
            expect(badges()[buildRemoteCloneKey('srv-13', 'r5')]).toBe(0);
            expect(perRepo).not.toHaveBeenCalled();
        });

        it('does not refresh again on the first stream connect, only on a reconnect', async () => {
            manyRepos();
            vi.mocked(fetchBadgeCounts).mockResolvedValueOnce(new Map());
            const batch = batchFake();
            render(<Wrapper><ReposProvider><AttentionConsumer /></ReposProvider></Wrapper>);
            await waitFor(() => expect(fetchBadgeCounts).toHaveBeenCalled());
            await act(async () => emitServerConnected(remoteUrl, false));
            expect(batch).not.toHaveBeenCalled();
            await act(async () => emitServerConnected(remoteUrl, true));
            await waitFor(() => expect(batch).toHaveBeenCalledTimes(1));
        });

        it('publishes fast repo status before a slow repo on the same owner finishes', async () => {
            manyRepos();
            vi.mocked(fetchBadgeCounts).mockResolvedValueOnce(new Map());
            const info = create(RepoGitSchema, { isGitRepo: true, branch: 'main' });
            vi.mocked(listRepoGit).mockImplementationOnce(async (_client, ids, options) => {
                for (const id of ids) options?.onResult?.(id, info);
                return Object.fromEntries(ids.map(id => [id, info]));
            });
            render(<Wrapper><ReposProvider><GitStatusConsumer /></ReposProvider></Wrapper>);
            const status = (id: string) => JSON.parse(screen.getByTestId('git-status').textContent!)[buildRemoteCloneKey('srv-13', id)];
            await waitFor(() => expect(status('r12')).toEqual({ branch: 'main', loading: false }));
            vi.mocked(listRepoGit).mockClear();
            let finish!: () => void;
            const next = create(RepoGitSchema, { isGitRepo: true, branch: 'updated' });
            vi.mocked(listRepoGit).mockImplementationOnce(async (_client, ids, options) => {
                for (const id of ids.slice(1)) options?.onResult?.(id, next);
                await new Promise<void>(resolve => { finish = resolve; });
                options?.onResult?.(ids[0], next);
                return Object.fromEntries(ids.map(id => [id, next]));
            });
            try {
                await act(async () => emitServerChange('git', [], [], remoteUrl));
                await waitFor(() => expect(status('r12')).toEqual({ branch: 'updated', loading: false }));
                expect(status('r0')).toEqual({ branch: 'main', loading: false });
                expect(listRepoGit).toHaveBeenCalledTimes(1);
                expect(listRepoGit).toHaveBeenCalledWith(getCocClientFor(remoteUrl), names, expect.objectContaining({ onResult: expect.any(Function) }));
            } finally {
                await act(async () => finish?.());
            }
            await waitFor(() => expect(status('r0')).toEqual({ branch: 'updated', loading: false }));
        });
    });

    it('holds badge, git and attention reads until the open chat has loaded', async () => {
        holdBackgroundReads('#repos/ws-1');
        try {
            repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('ws-1')]);
            vi.mocked(fetchBadgeCounts).mockResolvedValueOnce(new Map([['ws-1', { unread: 0, ralphAwaitingInput: 1 }]]));
            render(<Wrapper><ReposProvider><AttentionConsumer /></ReposProvider></Wrapper>);
            await waitFor(() => expect(repositoryServiceMocks.listProcessSummaries).toHaveBeenCalled());
            await new Promise(resolve => setTimeout(resolve, 50));
            expect(fetchBadgeCounts).not.toHaveBeenCalled();
            expect(listRepoGit).not.toHaveBeenCalled();
            await act(async () => releaseBackgroundReads());
            await waitFor(() => expect(fetchBadgeCounts).toHaveBeenCalledTimes(1));
            await waitFor(() => expect(listRepoGit).toHaveBeenCalledTimes(1));
            expect(listRepoGit).toHaveBeenCalledWith(getCocClientFor(), ['ws-1'], expect.objectContaining({
                signal: expect.any(AbortSignal), onResult: expect.any(Function),
            }));
        } finally {
            releaseBackgroundReads();
        }
    });

    it('routes clone attention by owner when local and remote workspaces share an id', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('ws-1')]);
        vi.mocked(fetchUnseenCount).mockResolvedValue(2);
        const remoteUrl = 'http://127.0.0.1:4000';
        aggregateRemoteWorkspacesMock.mockResolvedValue(remoteAggregate('srv-1', remoteUrl, 'ws-1'));
        const remoteAttention = fakeRalphAttention(getCocClientFor(remoteUrl)).mockResolvedValue({ count: 2 });
        render(<Wrapper><ReposProvider><AttentionConsumer /></ReposProvider></Wrapper>);
        const remoteKey = buildRemoteCloneKey('srv-1', 'ws-1');
        await waitFor(() => expect(JSON.parse(screen.getByTestId('attention').textContent!).badgeCounts[remoteKey]).toBe(4));
        expect(JSON.parse(screen.getByTestId('attention').textContent!).badgeCounts['ws-1']).toBe(2);
        remoteAttention.mockResolvedValue({ count: 0 });
        await act(async () => emitServerChange('ralph', ['ws-1'], [], remoteUrl));
        await waitFor(() => expect(JSON.parse(screen.getByTestId('attention').textContent!).badgeCounts[remoteKey]).toBe(2));
        expect(JSON.parse(screen.getByTestId('attention').textContent!).badgeCounts['ws-1']).toBe(2);
        remoteAttention.mockResolvedValue({ count: 1 });
        await act(async () => emitServerConnected(remoteUrl));
        await waitFor(() => expect(JSON.parse(screen.getByTestId('attention').textContent!).badgeCounts[remoteKey]).toBe(3));
    });

    it('reconciles native badges after persisted owner reads and unread changes, rejecting stale counts', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('ws-1')]);
        const baseUrl = 'https://owner.test';
        const remoteKey = buildRemoteCloneKey('srv-1', 'ws-1');
        aggregateRemoteWorkspacesMock.mockResolvedValue(remoteAggregate('srv-1', baseUrl, 'ws-1'));
        fakeRalphAttention(getCocClientFor(baseUrl)).mockResolvedValue({ count: 0 });
        // Seen state goes over ProjectService; the chat-list shim routes to a seenState fake on the client.
        (getCocClientFor(baseUrl) as any).seenState = { updateMany: vi.fn().mockResolvedValue({}), markUnseen: vi.fn().mockResolvedValue({ ok: true }) };
        vi.mocked(fetchUnseenCount).mockResolvedValue(1);
        render(<Wrapper><ReposProvider><AttentionConsumer /></ReposProvider></Wrapper>);
        const badges = () => JSON.parse(screen.getByTestId('attention').textContent!).badgeCounts;
        await waitFor(() => expect(badges()).toMatchObject({ 'ws-1': 1, [remoteKey]: 1 }));
        let resolveOld!: (value: number) => void;
        vi.mocked(fetchUnseenCount).mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
        await act(async () => {
            await patchSeenState('ws-1', [{ processId: 'proc', seenAt: '2026-05-02T00:00:00.000Z' }], { baseUrl });
        });
        expect(fetchUnseenCount).toHaveBeenLastCalledWith('ws-1', { baseUrl });
        vi.mocked(fetchUnseenCount).mockResolvedValueOnce(0);
        await act(async () => {
            await patchSeenState('ws-1', [{ processId: 'proc', seenAt: '2026-05-02T00:00:00.000Z' }], { baseUrl });
        });
        await waitFor(() => expect(badges()[remoteKey]).toBe(0));
        await act(async () => resolveOld(1));
        expect(badges()).toMatchObject({ 'ws-1': 1, [remoteKey]: 0 });
        await act(async () => { await deleteSeenEntry('ws-1', 'proc', { baseUrl }); });
        await waitFor(() => expect(badges()[remoteKey]).toBe(1));
        expect(badges()['ws-1']).toBe(1);
    });

    it('ignores a stale pause response after a newer answer response', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('ws-1')]);
        const attention = vi.mocked((getCocClientFor().workspaces as unknown as { ralphAttention: () => Promise<unknown> }).ralphAttention);
        render(<Wrapper><ReposProvider><AttentionConsumer /></ReposProvider></Wrapper>);
        await waitFor(() => expect(attention).toHaveBeenCalled());
        await waitFor(() => expect(JSON.parse(screen.getByTestId('attention').textContent!).badgeCounts['ws-1']).toBe(0));
        let resolvePause!: (value: { count: number }) => void;
        attention.mockImplementationOnce(() => new Promise(resolve => { resolvePause = resolve; }));
        await act(async () => emitServerChange('ralph', ['ws-1'], [], ''));
        await act(async () => emitServerChange('ralph', ['ws-1'], [], ''));
        await act(async () => resolvePause({ count: 1 }));
        expect(JSON.parse(screen.getByTestId('attention').textContent!).badgeCounts['ws-1']).toBe(0);
    });

    it('preserves known waiting attention if a refresh fails', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('ws-1')]);
        const attention = vi.mocked((getCocClientFor().workspaces as unknown as { ralphAttention: () => Promise<unknown> }).ralphAttention);
        attention.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error('offline'));
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            render(<Wrapper><ReposProvider><AttentionConsumer /></ReposProvider></Wrapper>);
            await waitFor(() => expect(JSON.parse(screen.getByTestId('attention').textContent!).badgeCounts['ws-1']).toBe(1));
            await act(async () => emitServerChange('ralph', ['ws-1'], [], ''));
            expect(JSON.parse(screen.getByTestId('attention').textContent!).badgeCounts['ws-1']).toBe(1);
            expect(warning).toHaveBeenCalledWith('Could not refresh Ralph input attention', expect.any(Error));
        } finally {
            warning.mockRestore();
        }
    });

    afterEach(() => {
        _resetRemoteSelectionForTests();
        _resetLocalWorkspaceForTests();
        window.history.replaceState(null, '', '/');
    });

    it('throws when useRepos is used outside ReposProvider', () => {
        // Suppress React error boundary console noise
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(() => {
            render(
                <Wrapper>
                    <ReposConsumer />
                </Wrapper>
            );
        }).toThrow('useRepos must be used within ReposProvider');
        spy.mockRestore();
    });

    it('starts in loading state', () => {
        repositoryServiceMocks.listWorkspaces.mockReturnValue(new Promise(() => {}));
        render(<ProviderWithConsumer />);
        expect(screen.getByTestId('loading')).toBeTruthy();
    });

    it('fetches and provides repo list on mount', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([makeWorkspace('ws-1', 'Repo One')]).workspaces);

        render(<ProviderWithConsumer />);
        await waitFor(() => {
            expect(screen.getByTestId('repo-ws-1')).toBeTruthy();
        });
        expect(screen.getByText('Repo One')).toBeTruthy();
    });

    it('fetches a single global /processes/summaries instead of per-workspace calls', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([makeWorkspace('ws-1')]).workspaces);

        render(<ProviderWithConsumer />);
        await waitFor(() => {
            expect(screen.getByTestId('repo-ws-1')).toBeTruthy();
        });

        expect(repositoryServiceMocks.listProcessSummaries).toHaveBeenCalledTimes(1);
        expect(repositoryServiceMocks.listProcessSummaries).toHaveBeenCalledWith();
    });

    it('updates process-derived card counts without rediscovering repositories or fetching git info', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('ws-1')]);
        render(
            <Wrapper>
                <ReposProvider><RepoStatsConsumer /></ReposProvider>
            </Wrapper>,
        );
        await waitFor(() => expect(screen.getByTestId('repo-stats').textContent).toBe('0/0/0'));
        await waitFor(() => expect(listRepoGit).toHaveBeenCalled());
        repositoryServiceMocks.listWorkspaces.mockClear();
        vi.mocked(listRepoGit).mockClear();

        act(() => {
            emitChatChange({ id: 'p-1', workspaceId: 'ws-1', status: 'running' }, '');
        });
        await waitFor(() => expect(screen.getByTestId('repo-stats').textContent).toBe('1/0/0'));

        act(() => {
            for (let index = 0; index < 100; index++) {
                emitChatChange({ id: 'p-1', workspaceId: 'ws-1', status: index === 99 ? 'completed' : 'running' }, '');
            }
        });
        await waitFor(() => expect(screen.getByTestId('repo-stats').textContent).toBe('0/1/0'));
        expect(repositoryServiceMocks.listWorkspaces).not.toHaveBeenCalled();
        expect(listRepoGit).not.toHaveBeenCalled();
    });

    it('drops a removed chat and re-reads everything on a chats signal naming no chat', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('ws-1')]);
        render(
            <Wrapper>
                <ReposProvider><RepoStatsConsumer /></ReposProvider>
            </Wrapper>,
        );
        await waitFor(() => expect(screen.getByTestId('repo-stats').textContent).toBe('0/0/0'));
        act(() => emitChatChange({ id: 'p-1', workspaceId: 'ws-1', status: 'running' }, ''));
        await waitFor(() => expect(screen.getByTestId('repo-stats').textContent).toBe('1/0/0'));
        act(() => emitChatChange({ id: 'p-1', removed: true }, ''));
        await waitFor(() => expect(screen.getByTestId('repo-stats').textContent).toBe('0/0/0'));
        expect(repositoryServiceMocks.listWorkspaces).toHaveBeenCalledTimes(1);
        act(() => emitServerChange('chats', [], [], ''));
        await waitFor(() => expect(repositoryServiceMocks.listWorkspaces).toHaveBeenCalledTimes(2));
    });

    it('refreshes topology once for a topology event and once on reconnect', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('ws-1')]);
        render(<ProviderWithConsumer />);
        await waitFor(() => expect(screen.getByTestId('repo-ws-1')).toBeTruthy());
        expect(repositoryServiceMocks.listWorkspaces).toHaveBeenCalledTimes(1);

        act(() => webSocketMock.options?.onConnect?.());
        expect(repositoryServiceMocks.listWorkspaces).toHaveBeenCalledTimes(1);

        act(() => emitServerChange('repos', ['ws-2'], [], ''));
        await waitFor(() => expect(repositoryServiceMocks.listWorkspaces).toHaveBeenCalledTimes(2));

        act(() => webSocketMock.options?.onConnect?.());
        await waitFor(() => expect(repositoryServiceMocks.listWorkspaces).toHaveBeenCalledTimes(3));
    });

    it('shows empty list when workspaces API returns empty array', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([]).workspaces);

        render(<ProviderWithConsumer />);
        await waitFor(() => {
            expect(screen.getByTestId('empty')).toBeTruthy();
        });
    });

    it('handles fetch error gracefully (empty repo list)', async () => {
        repositoryServiceMocks.listWorkspaces.mockRejectedValueOnce(new Error('Network fail'));
        render(<ProviderWithConsumer />);
        await waitFor(() => {
            expect(screen.getByTestId('empty')).toBeTruthy();
        });
    });

    it('keeps the last good list when a later refresh fails and only flags the error', async () => {
        repositoryServiceMocks.listWorkspaces
            .mockResolvedValueOnce([makeWorkspace('ws-1', 'Repo One')])
            .mockRejectedValueOnce(new Error('Network fail'));
        function ErrorFlag() {
            const { loadError } = useRepos();
            return <span data-testid="load-error">{String(loadError)}</span>;
        }
        render(
            <Wrapper>
                <ReposProvider>
                    <ReposConsumer />
                    <ErrorFlag />
                </ReposProvider>
            </Wrapper>
        );
        await waitFor(() => expect(screen.getByTestId('repo-ws-1')).toBeTruthy());
        expect(screen.getByTestId('load-error').textContent).toBe('false');

        act(() => emitServerChange('repos', ['ws-2'], [], ''));
        await waitFor(() => expect(screen.getByTestId('load-error').textContent).toBe('true'));
        expect(screen.getByTestId('repo-ws-1')).toBeTruthy();
    });

    it('excludes virtual workspaces from repo list', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([
                makeWorkspace('real-ws'),
                { ...makeWorkspace('virtual-ws'), virtual: true },
            ]).workspaces);

        render(<ProviderWithConsumer />);
        await waitFor(() => {
            expect(screen.getByTestId('repo-real-ws')).toBeTruthy();
        });
        expect(screen.queryByTestId('repo-virtual-ws')).toBeNull();
    });

    it('exposes refreshUnseenCounts as a function', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([makeWorkspace('ws-1')]).workspaces);

        render(<ProviderWithConsumer />);
        await waitFor(() => {
            expect(screen.getByTestId('repo-ws-1')).toBeTruthy();
        });
        expect(screen.getByTestId('has-refresh').textContent).toBe('function');
    });

    it('exposes online remote read failures and clears them after a successful retry', async () => {
        const failure = { serverId: 'arm', serverLabel: 'ubuntu-arm', baseUrl: 'http://arm', message: 'database is locked', outdated: false };
        repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('local-1')]);
        aggregateRemoteWorkspacesMock.mockResolvedValueOnce({ ...emptyAggregate(), groupWorkspaces: [], failures: [failure] });
        let fetchRepos: (() => Promise<void>) | undefined;
        function FailuresConsumer() {
            const value = useRepos();
            fetchRepos = value.fetchRepos;
            return <div data-testid="remote-failures">{value.remoteFailures.map(f => `${f.serverLabel}:${f.message}`).join('|')}</div>;
        }
        render(<Wrapper><ReposProvider><FailuresConsumer /></ReposProvider></Wrapper>);
        await waitFor(() => expect(screen.getByTestId('remote-failures').textContent).toBe('ubuntu-arm:database is locked'));

        aggregateRemoteWorkspacesMock.mockResolvedValueOnce({ ...emptyAggregate(), groupWorkspaces: [], failures: [] });
        await act(async () => { await fetchRepos!(); });
        expect(screen.getByTestId('remote-failures').textContent).toBe('');
    });

    describe('a failed first load', () => {
        const settle = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
        const failedFirstLoad = () => {
            repositoryServiceMocks.listWorkspaces
                .mockRejectedValueOnce(new Error('Failed to fetch'))
                .mockResolvedValue([makeWorkspace('ws-1', 'Repo One')]);
            firstReads.configLoaded = false;
            firstReads.retryRuntimeConfig.mockClear();
            firstReads.probeHealth.mockReset();
        };
        beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
        afterEach(() => { vi.useRealTimers(); firstReads.configLoaded = true; });

        it('reloads the projects and the runtime config once on the first connect', async () => {
            failedFirstLoad();
            firstReads.probeHealth.mockResolvedValue(false);
            render(<Wrapper><ReposProvider><ReposConsumer /></ReposProvider></Wrapper>);
            await settle(0);
            expect(screen.queryByTestId('repo-ws-1')).toBeNull();
            const reads = repositoryServiceMocks.listWorkspaces.mock.calls.length;

            await act(async () => { webSocketMock.options?.onConnect?.(); await vi.advanceTimersByTimeAsync(0); });
            expect(screen.getByTestId('repo-ws-1')).toBeTruthy();
            expect(repositoryServiceMocks.listWorkspaces).toHaveBeenCalledTimes(reads + 1);
            expect(firstReads.retryRuntimeConfig).toHaveBeenCalledTimes(1);
            await settle(10 * 60_000);
            expect(repositoryServiceMocks.listWorkspaces).toHaveBeenCalledTimes(reads + 1);
            expect(firstReads.probeHealth).not.toHaveBeenCalled();
        });

        it('asks with one small health check, backing off, and reloads once it answers', async () => {
            failedFirstLoad();
            firstReads.probeHealth.mockResolvedValue(false);
            render(<Wrapper><ReposProvider><ReposConsumer /></ReposProvider></Wrapper>);
            await settle(0);
            const reads = repositoryServiceMocks.listWorkspaces.mock.calls.length;

            await settle(5_000);
            await settle(10_000);
            await settle(20_000);
            expect(firstReads.probeHealth).toHaveBeenCalledTimes(3);
            expect(repositoryServiceMocks.listWorkspaces).toHaveBeenCalledTimes(reads);

            firstReads.probeHealth.mockResolvedValue(true);
            await settle(40_000);
            expect(screen.getByTestId('repo-ws-1')).toBeTruthy();
            expect(repositoryServiceMocks.listWorkspaces).toHaveBeenCalledTimes(reads + 1);
            await settle(10 * 60_000);
            expect(firstReads.probeHealth).toHaveBeenCalledTimes(4);
            expect(repositoryServiceMocks.listWorkspaces).toHaveBeenCalledTimes(reads + 1);
        });
    });

    describe('waiting for a remote server that does not answer', () => {
        const silent = { serverId: 'arm', serverLabel: 'ubuntu-arm', baseUrl: 'http://arm', message: "Can't reach ubuntu-arm", outdated: false, unreachable: true };
        const settle = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

        beforeEach(() => {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            probeRemoteServerMock.mockReset();
        });
        afterEach(() => { vi.useRealTimers(); });

        it('does not poll a server the registry already calls offline', async () => {
            const offline = { serverId: 'arm', serverLabel: 'ubuntu-arm', serverIdentity: 'id', baseUrl: 'http://arm', online: false, workspaces: [], gitInfo: {} };
            aggregateRemoteWorkspacesMock.mockResolvedValue({ ...emptyAggregate(), sources: [offline], failures: [] });
            render(<Wrapper><ReposProvider><div /></ReposProvider></Wrapper>);
            await settle(0);
            const reads = aggregateRemoteWorkspacesMock.mock.calls.length;
            await settle(10 * 60_000);
            expect(probeRemoteServerMock).not.toHaveBeenCalled();
            expect(aggregateRemoteWorkspacesMock).toHaveBeenCalledTimes(reads);
        });

        it('asks an unanswered online server with one small request, backing off to 60 s, then reloads once', async () => {
            aggregateRemoteWorkspacesMock.mockResolvedValue({ ...emptyAggregate(), failures: [silent] });
            probeRemoteServerMock.mockResolvedValue(false);
            render(<Wrapper><ReposProvider><div /></ReposProvider></Wrapper>);
            await settle(0);
            const reads = aggregateRemoteWorkspacesMock.mock.calls.length;

            await settle(5_000);
            expect(probeRemoteServerMock).toHaveBeenCalledTimes(1);
            await settle(10_000);
            await settle(20_000);
            expect(probeRemoteServerMock).toHaveBeenCalledTimes(3);
            await settle(40_000);
            await settle(60_000);
            await settle(60_000);
            expect(probeRemoteServerMock).toHaveBeenCalledTimes(6);
            expect(probeRemoteServerMock).toHaveBeenCalledWith('http://arm');
            expect(aggregateRemoteWorkspacesMock).toHaveBeenCalledTimes(reads);

            probeRemoteServerMock.mockResolvedValue(true);
            aggregateRemoteWorkspacesMock.mockResolvedValue(emptyAggregate());
            await settle(60_000);
            expect(aggregateRemoteWorkspacesMock).toHaveBeenCalledTimes(reads + 1);
            await settle(10 * 60_000);
            expect(probeRemoteServerMock).toHaveBeenCalledTimes(7);
            expect(aggregateRemoteWorkspacesMock).toHaveBeenCalledTimes(reads + 1);
        });

        it('does not ask while the page is hidden', async () => {
            aggregateRemoteWorkspacesMock.mockResolvedValue({ ...emptyAggregate(), failures: [silent] });
            probeRemoteServerMock.mockResolvedValue(false);
            const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
            render(<Wrapper><ReposProvider><div /></ReposProvider></Wrapper>);
            await settle(0);
            await settle(5 * 60_000);
            expect(probeRemoteServerMock).not.toHaveBeenCalled();
            visibility.mockReturnValue('visible');
            await settle(5_000);
            expect(probeRemoteServerMock).toHaveBeenCalledTimes(1);
            visibility.mockRestore();
        });
    });

    it('retains non-fatal remote aggregation warnings in context', async () => {
        repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce([
            makeWorkspace('local-1', 'Local Repo'),
        ]);
        aggregateRemoteWorkspacesMock.mockResolvedValueOnce({
            sources: [],
            workspaces: [],
            gitInfo: {},
            warnings: ['ubuntu-arm: connection timed out'],
        });

        render(<ProviderWithConsumer />);

        await waitFor(() => {
            expect(screen.getByTestId('remote-warnings').textContent)
                .toBe('ubuntu-arm: connection timed out');
        });
        expect(screen.getByTestId('repo-local-1')).toBeTruthy();
    });

    it.each(['new-local', buildRemoteCloneKey('box-b', 'new-remote')])(
        'preserves selection %s made while an older workspace read is pending',
        async selectedId => {
            repositoryServiceMocks.listWorkspaces.mockResolvedValue([makeWorkspace('original')]);
            aggregateRemoteWorkspacesMock.mockResolvedValue({ ...emptyAggregate(), groupWorkspaces: [] });
            let refresh!: () => Promise<void>;
            let select!: (id: string) => void;
            function SelectionDuringRefresh() {
                refresh = useRepos().fetchRepos;
                const { dispatch } = useApp();
                select = id => dispatch({ type: 'SET_SELECTED_REPO', id });
                return <SelectedRepoConsumer />;
            }
            render(<Wrapper><ReposProvider><SelectionDuringRefresh /></ReposProvider></Wrapper>);
            await waitFor(() => expect(screen.getByTestId('repo-loading').textContent).toBe('false'));
            act(() => select('original'));

            let release!: (workspaces: ReturnType<typeof makeWorkspace>[]) => void;
            repositoryServiceMocks.listWorkspaces.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
            let pending!: Promise<void>;
            act(() => { pending = refresh(); });
            act(() => select(selectedId));
            await act(async () => {
                release([makeWorkspace('original')]);
                await pending;
            });
            expect(screen.getByTestId('selected-repo').textContent).toBe(selectedId);

            // A read begun after the selection can still confirm a removal.
            await act(async () => { await refresh(); });
            expect(screen.getByTestId('selected-repo').textContent).toBe('none');
        },
    );

    it('does not deselect a virtual workspace (e.g. my_work) on refresh', async () => {
        // Regression: fetchRepos() used to check the filtered `enriched` list
        // (which excludes virtual workspaces) to decide whether to clear selection.
        // Virtual workspaces like my_work were never in that list, so every
        // refresh would dispatch SET_SELECTED_REPO(null).
        repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([
                makeWorkspace('real-ws'),
                { ...makeWorkspace('my_work', 'My Work'), virtual: true },
            ]).workspaces);

        render(<ProviderWithPreselectedRepo repoId="my_work" />);

        // Wait for repos to load
        await waitFor(() => {
            expect(screen.getByTestId('repo-loading').textContent).toBe('false');
        });

        // The virtual workspace should still be selected
        expect(screen.getByTestId('selected-repo').textContent).toBe('my_work');
    });

    it('preserves a remote group selection when another server has the same group id', async () => {
        const groupId = 'group-xstore';
        const selected = buildRemoteCloneKey('box-b', groupId);
        repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce([
            { ...makeWorkspace(groupId, 'XStore'), virtual: true },
        ]);
        const groupWorkspaces = ['box-a', 'box-b'].flatMap(serverId =>
            tagRemoteWorkspaces(
                { id: serverId, label: serverId },
                `http://${serverId}:4000`,
                [{ ...makeWorkspace(groupId, 'XStore'), virtual: true }],
                false,
            ));
        aggregateRemoteWorkspacesMock.mockResolvedValueOnce({
            ...emptyAggregate(), groupWorkspaces,
        });
        render(<ProviderWithPreselectedRepo repoId={selected} />);
        await waitFor(() => {
            expect(screen.getByTestId('repo-loading').textContent).toBe('false');
        });
        expect(screen.getByTestId('selected-repo').textContent).toBe(selected);
        expect(screen.getByTestId('last-workspace').textContent).toBe('none');
    });

    it('clears selection when a non-virtual repo is removed', async () => {
        // The guard should still clear selection for repos that genuinely disappear
        repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([
                makeWorkspace('remaining-ws'),
                // 'removed-ws' is NOT in the response — it was unregistered
            ]).workspaces);

        render(<ProviderWithPreselectedRepo repoId="removed-ws" />);

        await waitFor(() => {
            expect(screen.getByTestId('repo-loading').textContent).toBe('false');
        });

        // Selection should have been cleared because 'removed-ws' is gone
        expect(screen.getByTestId('selected-repo').textContent).toBe('none');
    });

    // ── AC-08: remote-clone selection persistence across reload ──────────────
    describe('remote clone grouping', () => {
        it.each([null, undefined])('keeps an unavailable clone out of another server\'s Git group (git=%s)', async unavailableGit => {
            repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce([]);
            const a = remoteAggregate('box-a', 'https://box-a.example', 'same');
            const b = remoteAggregate('box-b', 'https://box-b.example', 'same');
            for (const url of ['https://box-a.example', 'https://box-b.example']) {
                fakeRalphAttention(getCocClientFor(url)).mockResolvedValue({ count: 0 });
            }
            const bKey = buildRemoteCloneKey('box-b', 'same');
            const aKey = buildRemoteCloneKey('box-a', 'same');
            const git = { isGitRepo: true, branch: 'main', dirty: false, remoteUrl: 'https://github.com/acme/b.git' };
            vi.mocked(listRepoGit).mockImplementation(async (client, ids, options) => {
                const info = client.options.baseUrl === 'https://box-b.example' ? create(RepoGitSchema, git) : null;
                for (const id of ids) options?.onResult?.(id, info);
                return Object.fromEntries(ids.map(id => [id, info]));
            });
            aggregateRemoteWorkspacesMock.mockResolvedValueOnce({
                ...a, workspaces: [...a.workspaces, ...b.workspaces],
                gitInfo: { same: git, [bKey]: git, ...(unavailableGit === null ? { [aKey]: null } : {}) },
            });
            function GroupProbe() {
                const { repos } = useRepos();
                return <>
                    <div data-testid="owner-groups">{groupReposByRemote(repos, {}).map(group =>
                        `${groupKey(group)}=${group.repos.map(repo => getWorkspaceSelectionId(repo.workspace)).join(',')}`).join('|')}</div>
                    <div data-testid="git-loaded">{String(repos.length === 2 && repos.every(repo => !repo.gitInfoLoading))}</div>
                </>;
            }
            render(<Wrapper><ReposProvider><GroupProbe /></ReposProvider></Wrapper>);
            await waitFor(() => expect(screen.getByTestId('git-loaded')).toHaveTextContent('true'));
            expect(screen.getByTestId('owner-groups').textContent).toBe(`github.com/acme/b=${bKey}|workspace:${aKey}=${aKey}`);
        });
    });

    describe('remote-clone selection persistence (AC-08)', () => {
        const remoteSelectionId = buildRemoteCloneKey('srv-1', 'remote-ws');

        it('restores the persisted remote clone once aggregation completes (cold reload, no hash)', async () => {
            // Simulate a prior session having selected the remote clone.
            persistRemoteSelection({ serverId: 'srv-1', workspaceId: 'remote-ws' });
            // Reload: local workspaces load first; the remote clone appears only
            // after aggregateRemoteWorkspaces resolves.
            repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([makeWorkspace('local-1')]).workspaces);
            aggregateRemoteWorkspacesMock.mockResolvedValueOnce(remoteAggregate('srv-1', 'http://127.0.0.1:4000', 'remote-ws'));

            // No pre-selection (nothing set the hash) — restore must drive it.
            render(
                <Wrapper>
                    <ReposProvider>
                        <SelectedRepoConsumer />
                    </ReposProvider>
                </Wrapper>
            );

            await waitFor(() => {
                expect(screen.getByTestId('selected-repo').textContent).toBe(remoteSelectionId);
            });
            // The remote workspace is present in the merged list.
            expect(screen.getByTestId('repo-remote-ws')).toBeTruthy();
        });

        it('restores via serverId after devtunnel PORT REASSIGNMENT (baseUrl differs on reload)', async () => {
            // Persisted at :4000; on reload the SAME server is forwarded at :9999.
            persistRemoteSelection({ serverId: 'srv-1', workspaceId: 'remote-ws' });
            repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([makeWorkspace('local-1')]).workspaces);
            aggregateRemoteWorkspacesMock.mockResolvedValueOnce(remoteAggregate('srv-1', 'http://127.0.0.1:9999', 'remote-ws'));

            render(
                <Wrapper>
                    <ReposProvider>
                        <SelectedRepoConsumer />
                    </ReposProvider>
                </Wrapper>
            );

            // Resolved purely via the stable serverId — the changed baseUrl/port
            // does not prevent restoration.
            await waitFor(() => {
                expect(screen.getByTestId('selected-repo').textContent).toBe(remoteSelectionId);
            });
        });

        it('keeps a hash-restored remote selection (id matches the persisted pair)', async () => {
            // Cold load where the hash DID set the remote id (via Router); restore
            // confirms it via serverId and leaves it selected (idempotent).
            persistRemoteSelection({ serverId: 'srv-1', workspaceId: 'remote-ws' });
            repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([makeWorkspace('local-1')]).workspaces);
            aggregateRemoteWorkspacesMock.mockResolvedValueOnce(remoteAggregate('srv-1', 'http://127.0.0.1:4000', 'remote-ws'));

            render(<ProviderWithPreselectedRepo repoId={remoteSelectionId} />);

            await waitFor(() => {
                expect(screen.getByTestId('repo-loading').textContent).toBe('false');
            });
            expect(screen.getByTestId('selected-repo').textContent).toBe(remoteSelectionId);
        });

        it('does not hijack an unrelated active local selection', async () => {
            // A remote clone is persisted, but on this load the user is on a local
            // repo. Restore must NOT yank them to the remote clone.
            persistRemoteSelection({ serverId: 'srv-1', workspaceId: 'remote-ws' });
            repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([makeWorkspace('local-1')]).workspaces);
            aggregateRemoteWorkspacesMock.mockResolvedValueOnce(remoteAggregate('srv-1', 'http://127.0.0.1:4000', 'remote-ws'));

            render(<ProviderWithPreselectedRepo repoId="local-1" />);

            await waitFor(() => {
                expect(screen.getByTestId('repo-loading').textContent).toBe('false');
            });
            // Stays on the local repo the user is actually viewing.
            expect(screen.getByTestId('selected-repo').textContent).toBe('local-1');
        });

        it('selecting a LOCAL clone clears any persisted remote pair (local unchanged)', async () => {
            // Stale remote pair from before; the active selection is local. The
            // write effect drops the remote pair so a later reload won't resurrect it.
            persistRemoteSelection({ serverId: 'srv-1', workspaceId: 'remote-ws' });
            repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([makeWorkspace('local-1')]).workspaces);
            // No remote workspace this time (server gone) so local-1 is the only repo.
            aggregateRemoteWorkspacesMock.mockResolvedValueOnce(emptyAggregate());

            render(<ProviderWithPreselectedRepo repoId="local-1" />);

            await waitFor(() => {
                expect(screen.getByTestId('selected-repo').textContent).toBe('local-1');
            });
            await waitFor(() => {
                expect(loadPersistedRemoteSelection()).toBeNull();
            });
        });

        it('persists the { serverId, workspaceId } pair when a remote clone is selected', async () => {
            // Remote clone present and selected → the stable pair is written.
            repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([makeWorkspace('local-1')]).workspaces);
            aggregateRemoteWorkspacesMock.mockResolvedValueOnce(remoteAggregate('srv-1', 'http://127.0.0.1:4000', 'remote-ws'));

            render(<ProviderWithPreselectedRepo repoId={remoteSelectionId} />);

            await waitFor(() => {
                expect(screen.getByTestId('selected-repo').textContent).toBe(remoteSelectionId);
            });
            await waitFor(() => {
                expect(loadPersistedRemoteSelection()).toEqual({ serverId: 'srv-1', workspaceId: 'remote-ws' });
            });
        });
    });

    // ── AC-03: last-active workspace persistence + cold-load seeding ─────────
    // The scope switcher must keep showing (and switch back to) the last-active
    // workspace after a reload that lands on a virtual scope — for LOCAL folders
    // (new here) as well as remote clones (already covered by AC-08 above).
    describe('last-active workspace persistence (AC-03)', () => {
        it('persists a LOCAL workspace id when it is selected', async () => {
            repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([makeWorkspace('local-1')]).workspaces);

            render(<ProviderWithPreselectedRepo repoId="local-1" />);

            await waitFor(() => {
                expect(screen.getByTestId('selected-repo').textContent).toBe('local-1');
            });
            await waitFor(() => {
                expect(loadPersistedLocalWorkspaceSelection()).toBe('local-1');
            });
        });

        it('selecting a remote clone clears the stale LOCAL last-active key (mutual exclusivity)', async () => {
            const remoteSelectionId = buildRemoteCloneKey('srv-1', 'remote-ws');
            // A local folder was the last-active workspace before this session.
            persistLocalWorkspaceSelection('local-old');
            repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([makeWorkspace('local-1')]).workspaces);
            aggregateRemoteWorkspacesMock.mockResolvedValueOnce(remoteAggregate('srv-1', 'http://127.0.0.1:4000', 'remote-ws'));

            render(<ProviderWithPreselectedRepo repoId={remoteSelectionId} />);

            await waitFor(() => {
                expect(screen.getByTestId('selected-repo').textContent).toBe(remoteSelectionId);
            });
            // The remote pair is now the last-active hint; the local key is dropped.
            await waitFor(() => {
                expect(loadPersistedLocalWorkspaceSelection()).toBeNull();
            });
        });

        it('seeds lastWorkspaceRepoId from a persisted LOCAL id when reload lands on a virtual scope', async () => {
            // Prior session ended on local-1; reload lands on My Work (virtual).
            persistLocalWorkspaceSelection('local-1');
            repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([
                makeWorkspace('local-1'),
                { ...makeWorkspace('my_work', 'My Work'), virtual: true },
            ]).workspaces);

            render(<ProviderWithPreselectedRepo repoId="my_work" />);

            await waitFor(() => {
                expect(screen.getByTestId('repo-loading').textContent).toBe('false');
            });
            // Active scope stays virtual (display-only restore) …
            expect(screen.getByTestId('selected-repo').textContent).toBe('my_work');
            // … while the remembered workspace is seeded for the switcher.
            await waitFor(() => {
                expect(screen.getByTestId('last-workspace').textContent).toBe('local-1');
            });
        });

        it('seeds lastWorkspaceRepoId from a persisted REMOTE pair when reload lands on a virtual scope', async () => {
            const remoteSelectionId = buildRemoteCloneKey('srv-1', 'remote-ws');
            persistRemoteSelection({ serverId: 'srv-1', workspaceId: 'remote-ws' });
            repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([
                makeWorkspace('local-1'),
                { ...makeWorkspace('my_work', 'My Work'), virtual: true },
            ]).workspaces);
            aggregateRemoteWorkspacesMock.mockResolvedValueOnce(remoteAggregate('srv-1', 'http://127.0.0.1:4000', 'remote-ws'));

            render(<ProviderWithPreselectedRepo repoId="my_work" />);

            await waitFor(() => {
                expect(screen.getByTestId('repo-loading').textContent).toBe('false');
            });
            expect(screen.getByTestId('selected-repo').textContent).toBe('my_work');
            await waitFor(() => {
                expect(screen.getByTestId('last-workspace').textContent).toBe(remoteSelectionId);
            });
        });

        it('does not seed a stale workspace over an active concrete selection', async () => {
            // local-old was persisted, but this load is actively on local-1 → the
            // active selection wins and remains the remembered workspace.
            persistLocalWorkspaceSelection('local-old');
            repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([
                makeWorkspace('local-1'),
                makeWorkspace('local-old'),
            ]).workspaces);

            render(<ProviderWithPreselectedRepo repoId="local-1" />);

            await waitFor(() => {
                expect(screen.getByTestId('selected-repo').textContent).toBe('local-1');
            });
            expect(screen.getByTestId('last-workspace').textContent).toBe('local-1');
        });
    });

    describe('legacy path-only repo deep links', () => {
        it('resolves an old path-only hash to the migrated local workspace and preserves the suffix', async () => {
            const rootPath = '/repos/shared-path';
            const legacyId = legacyPathOnlyWorkspaceIdForRootPath(rootPath);
            const migrated = { ...makeWorkspace('ws-v2-local', 'Migrated Local'), rootPath };
            repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([migrated]).workspaces);
            location.hash = '#repos/' + encodeURIComponent(legacyId) + '/git';

            render(<ProviderWithPreselectedRepo repoId={legacyId} />);

            await waitFor(() => {
                expect(screen.getByTestId('selected-repo').textContent).toBe('ws-v2-local');
            });
            expect(location.hash).toBe('#repos/ws-v2-local/git');
        });

        it('resolves an old path-only hash to the single matching remote clone key', async () => {
            const rootPath = '/repos/remote-shared-path';
            const legacyId = legacyPathOnlyWorkspaceIdForRootPath(rootPath);
            const expectedSelectionId = buildRemoteCloneKey('srv-1', 'ws-v2-remote');
            const tagged = tagRemoteWorkspaces(
                { id: 'srv-1', label: 'srv-1' },
                'http://127.0.0.1:4000',
                [{ id: 'ws-v2-remote', name: 'Remote Migrated', rootPath }],
                false,
                { connection: 'online' },
            );
            repositoryServiceMocks.listWorkspaces.mockResolvedValueOnce(makeWorkspacesResponse([]).workspaces);
            aggregateRemoteWorkspacesMock.mockResolvedValueOnce({ sources: [], workspaces: tagged, gitInfo: {}, warnings: [] });
            location.hash = '#repos/' + encodeURIComponent(legacyId) + '/chats';

            render(<ProviderWithPreselectedRepo repoId={legacyId} />);

            await waitFor(() => {
                expect(screen.getByTestId('selected-repo').textContent).toBe(expectedSelectionId);
            });
            expect(location.hash).toBe('#repos/' + encodeURIComponent(expectedSelectionId) + '/chats');
        });
    });
});
