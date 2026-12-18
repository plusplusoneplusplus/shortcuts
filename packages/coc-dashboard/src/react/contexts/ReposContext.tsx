/**
 * ReposContext — shared repository state for TopBar (tab strip) and ReposView.
 * Moves repo fetching, WebSocket subscriptions, and unseen count computation
 * out of ReposView so they are available to the full app shell.
 */

import {
    createContext,
    useContext,
    useState,
    useEffect,
    useCallback,
    useRef,
    useMemo,
    type ReactNode,
} from 'react';
import { useApp } from './AppContext';
import { useQueue } from './QueueContext';
import { fetchUnseenCount, SEEN_STATE_CHANGED_EVENT, type SeenStateChange } from '../hooks/preferences/seenStateApi';
import { publishDashboardTopology } from '../shared/dashboard-discovery/topology';
import { useWebSocket } from '../hooks/useWebSocket';
import { subscribeServerChanges, subscribeServerConnected } from '../api/serverChanges';
import { subscribeChatChanges } from '../api/chatChanges';
import { fetchBadgeCounts } from '../api/badgeCounts';
import { afterOpenChat } from '../api/backgroundReads';
import {
    getWorkspaceGitInfo,
    listProcessSummaries,
    listQueueRepos,
    listWorkspacesWithPlanCounts,
} from '../repos/repositoryService';
import { probeHealth } from '../repos/serverProbe';
import { getApiBase, retryRuntimeConfig, runtimeConfigLoaded } from '../utils/config';
import { aggregateRemoteWorkspaces, isRemoteWorkspace, probeRemoteServer } from '../repos/remoteWorkspaceAggregation';
import {
    clearPersistedRemoteSelection,
    loadPersistedRemoteSelection,
    persistRemoteSelection,
    resolvePersistedRemoteSelection,
} from '../repos/remoteSelectionPersistence';
import {
    clearPersistedLocalWorkspaceSelection,
    loadPersistedLocalWorkspaceSelection,
    persistLocalWorkspaceSelection,
    resolvePersistedLocalWorkspace,
} from '../repos/lastLocalWorkspacePersistence';
import {
    findRepoBySelectionId,
    getRepoSelectionId,
    getWorkspaceSelectionId,
    parseRemoteCloneKey,
    resolveLegacyPathOnlySelectionId,
    rewriteRepoHashSelectionId,
} from '../repos/cloneIdentity';
import { registerLocalWorkspaceIds, setActiveCloneForRouting } from '../repos/cloneRegistry';
import { getCocClientFor, getSpaCocClient } from '../api/cocClient';
import { ServerService } from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcTargetOf } from '../api/rpc';
import { workspaceReadSource } from '../api/workspaceReads';
import { useRepoGroupAggregatedChatsEnabled } from '../hooks/feature-flags/useRepoGroupAggregatedChatsEnabled';
import { RepoGroupBadgeFeed, type RepoGroupUnreadBadge } from '../repos/RepoGroupBadgeFeed';
import { isRepoGroupWorkspaceId } from '../repos/virtualWorkspaceIds';

import type { RepoData } from '../repos/repoGrouping';
import { backgroundRefreshPaused } from '../shared/backgroundRefresh';
import type { AggregatedRemoteWorkspaces, RemoteSourceFailure, RemoteWorkspaceInfo } from '../repos/remoteWorkspaceAggregation';
import { ralphSessions } from '../api/ralphSessions';
import { getRepoGit, listRepoGit } from '../repos/repoGitRead';

type GitInfoBatchTrigger = 'initial-topology-load' | 'topology-change' | 'reconnect' | 'manual-refresh';

// ── Context shape ──────────────────────────────────────────────────────

const REMOTE_RETRY_FIRST_MS = 5_000;
const REMOTE_RETRY_MAX_MS = 60_000;

export interface ReposContextValue {
    repos: RepoData[];
    loading: boolean;
    /** True when the latest list load failed; cleared by the next successful load. */
    loadError: boolean;
    /** Non-fatal remote aggregation failures from the latest repository refresh. */
    remoteWarnings?: string[];
    /**
     * Repo-group virtual workspaces contributed by remote CoC servers, tagged with
     * their server marker. Kept separate from `repos` because a group is a picker
     * entry, not a repository card; the workspace picker merges these with the
     * local groups from `AppContext.workspaces`. (AC-02)
     */
    remoteGroupWorkspaces: RemoteWorkspaceInfo[];
    /** Online remote servers whose list failed to load (their sections show the error and a Retry). */
    remoteFailures: RemoteSourceFailure[];
    fetchRepos: () => Promise<void>;
    unseenCounts: Record<string, number>;
    /** Persisted Ralph requests for human input, independent of process seen-state. */
    ralphAttentionCounts: Record<string, number>;
    /** Combined badge projection; neither source count is mutated. */
    badgeCounts: Record<string, number>;
    /** Incomplete aggregate counts, keyed by concrete group selection. */
    badgePartial?: Record<string, boolean>;
    refreshUnseenCounts: (wsIds: string[]) => Promise<void>;
}

const ReposContext = createContext<ReposContextValue | null>(null);

/**
 * Build RepoData entries for aggregated remote workspaces. git-info comes from
 * the per-server data already fetched by the aggregator (online sources);
 * offline (cached) sources have none, so those rows fall back to the
 * workspace's own isGitRepo flag. Remote
 * rows are never re-sent to the local git-info batch.
 */
function buildRemoteRepoData(aggregate: AggregatedRemoteWorkspaces): RepoData[] {
    return aggregate.workspaces.map((ws): RepoData => {
        const selectionId = getWorkspaceSelectionId(ws);
        // Missing or null data belongs to this clone; a bare id can name a
        // different server's workspace and must not supply its Git identity.
        const git = aggregate.gitInfo[selectionId];
        return {
            workspace: ws,
            gitInfo: git ?? { isGitRepo: !!ws.isGitRepo, branch: null, dirty: false },
            // Offline (cached) rows never resolve git-info; online rows already have it.
            gitInfoLoading: false,
            stats: { success: 0, failed: 0, running: 0 },
            taskCount: 0,
        };
    });
}

// ── Provider ──────────────────────────────────────────────────────────

export function ReposProvider({ children }: { children: ReactNode }) {
    const { state: appState, dispatch } = useApp();
    const { dispatch: queueDispatch } = useQueue();

    const [repos, setRepos] = useState<RepoData[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);
    const [remoteWarnings, setRemoteWarnings] = useState<string[]>([]);
    const [remoteGroupWorkspaces, setRemoteGroupWorkspaces] = useState<RemoteWorkspaceInfo[]>([]);
    const [remoteFailures, setRemoteFailures] = useState<RemoteSourceFailure[]>([]);
    // Servers the registry calls online that did not answer the project list read. A server the registry
    // already calls offline is not here: its status change starts the reload.
    const [silentServers, setSilentServers] = useState<Array<{ serverId: string; baseUrl: string }>>([]);
    const [targetServerSources, setTargetServerSources] = useState<AggregatedRemoteWorkspaces['sources']>([]);
    const [pageOriginIdentity, setPageOriginIdentity] = useState<string>();
    const [pageOriginObservation, setPageOriginObservation] = useState(0);
    const aggregatedChats = useRepoGroupAggregatedChatsEnabled();
    const [groupBadges, setGroupBadges] = useState<Record<string, RepoGroupUnreadBadge>>({});
    const updateGroupBadge = useCallback((key: string, badge: RepoGroupUnreadBadge | undefined) => {
        setGroupBadges(prev => {
            if (prev[key]?.unread === badge?.unread && prev[key]?.partial === badge?.partial) return prev;
            const next = { ...prev };
            if (badge) next[key] = badge; else delete next[key];
            return next;
        });
    }, []);
    const badgeGroups = useMemo(() => aggregatedChats ? [
        ...appState.workspaces.filter(workspace => isRepoGroupWorkspaceId(workspace.id)),
        ...remoteGroupWorkspaces,
    ] : [], [aggregatedChats, appState.workspaces, remoteGroupWorkspaces]);

    useEffect(() => {
        setPageOriginIdentity(undefined);
        const controller = new AbortController();
        const timer = setTimeout(() => {
            controller.abort();
            console.warn('Could not observe dashboard page-origin identity: timed out');
        }, 5000);
        void createRpcClient(ServerService, rpcTargetOf(getCocClientFor())).getServer({}, { signal: controller.signal }).then(({ server }) => {
            if (controller.signal.aborted) return;
            const identity = server?.identity ?? '';
            if (identity.trim().length > 0 && identity.length <= 512) {
                setPageOriginIdentity(identity);
            } else if (identity) {
                console.warn('Could not observe dashboard page-origin identity: invalid identity');
            }
        }).catch(() => {
            if (!controller.signal.aborted) console.warn('Could not observe dashboard page-origin identity');
        }).finally(() => clearTimeout(timer));
        return () => {
            controller.abort();
            clearTimeout(timer);
        };
    }, [pageOriginObservation]);

    useEffect(() => {
        publishDashboardTopology(appState.selectedRepoId, [
            ...appState.workspaces,
            ...repos.filter(repo => isRemoteWorkspace(repo.workspace)).map(repo => repo.workspace),
            ...remoteGroupWorkspaces,
        ], pageOriginIdentity, targetServerSources);
    }, [appState.selectedRepoId, appState.workspaces, repos, remoteGroupWorkspaces, pageOriginIdentity, targetServerSources]);
    useEffect(() => () => publishDashboardTopology(null, []), []);

    const selectedRepoIdRef = useRef<string | null>(null);

    // Keep selectedRepoId in a ref so fetchRepos doesn't recreate on every selection change
    selectedRepoIdRef.current = appState.selectedRepoId;

    const hasConnectedOnceRef = useRef(false);
    // The first reads (project list, runtime config) failed, for example because the server was restarting.
    const loadedOnceRef = useRef(false);
    /** The first load while it runs: a connect during it waits for it rather than reading everything twice. */
    const firstLoadRef = useRef<Promise<void> | undefined>(undefined);
    const [waitingForServer, setWaitingForServer] = useState(false);
    const gitInfoAbortRef = useRef<AbortController | null>(null);

    // Per-repo unseen counts, fetched from the server.
    const [unseenCounts, setUnseenCounts] = useState<Record<string, number>>({});
    const [ralphAttentionCounts, setRalphAttentionCounts] = useState<Record<string, number>>({});
    const attentionRequestsRef = useRef<Record<string, number>>({});
    const seenRequestsRef = useRef<Record<string, number>>({});
    const reposRef = useRef(repos);
    reposRef.current = repos;

    // One request per server for all of its repos (the badge of each repo is
    // split out from the answer); waits for the open chat on a project page.
    const refreshRalphAttention = useCallback((targets: RepoData[]) => afterOpenChat(async () => {
        const byServer = new Map<string, RepoData[]>();
        for (const repo of targets) {
            const key = isRemoteWorkspace(repo.workspace) ? repo.workspace.baseUrl : '';
            byServer.set(key, [...(byServer.get(key) ?? []), repo]);
        }
        await Promise.all([...byServer].map(async ([baseUrl, repos]) => {
            const requests = repos.map(repo => {
                const key = getRepoSelectionId(repo);
                const request = (attentionRequestsRef.current[key] ?? 0) + 1;
                attentionRequestsRef.current[key] = request;
                return { repo, key, request };
            });
            try {
                const counts = await ralphSessions(baseUrl ? getCocClientFor(baseUrl) : getCocClientFor())
                    .ralphAttentionBatch(repos.map(repo => repo.workspace.id));
                const fresh: Record<string, number> = {};
                for (const { repo, key, request } of requests) {
                    if (attentionRequestsRef.current[key] === request && repo.workspace.id in counts) fresh[key] = counts[repo.workspace.id];
                }
                setRalphAttentionCounts(prev => ({ ...prev, ...fresh }));
            } catch (error) {
                console.warn('Could not refresh Ralph input attention', error);
            }
        }));
    }), []);

    const refreshAttentionForEvent = useCallback((workspaceId: string, baseUrl?: string) => {
        const targets = reposRef.current.filter(repo =>
            repo.workspace.id === workspaceId &&
            (baseUrl
                ? isRemoteWorkspace(repo.workspace) && repo.workspace.baseUrl === baseUrl
                : !isRemoteWorkspace(repo.workspace)));
        void refreshRalphAttention(targets);
    }, [refreshRalphAttention]);

    // Seed repoQueueMap from GetQueue include_repos (single call for all repos)
    const seedRepoQueueStats = useCallback(async (enriched: RepoData[]) => {
        try {
            const queueReposRes = await listQueueRepos();
            const queueRepos = queueReposRes?.repos || [];
            for (const qr of queueRepos) {
                const match = enriched.find(r => !isRemoteWorkspace(r.workspace) && r.workspace.rootPath === qr.rootPath);
                const repoId = match?.workspace.id ?? qr.repoId;
                queueDispatch({
                    type: 'REPO_QUEUE_STATS_UPDATED',
                    repoId,
                    source: workspaceReadSource(getCocClientFor()),
                    stats: {
                        queued: qr.queuedCount ?? 0,
                        running: qr.runningCount ?? 0,
                        total: 0,
                        isPaused: qr.isPaused ?? false,
                        isDraining: false,
                    },
                });
            }
        } catch { /* fire-and-forget */ }
    }, [queueDispatch]);

    // Fetch per-repo unseen counts from the server
    const refreshUnseenCounts = useCallback(async (wsIds: string[]) => {
        await Promise.all(wsIds.map(async id => {
            const repo = findRepoBySelectionId(reposRef.current, id);
            const baseUrl = repo && isRemoteWorkspace(repo.workspace) ? repo.workspace.baseUrl : undefined;
            const request = (seenRequestsRef.current[id] ?? 0) + 1;
            seenRequestsRef.current[id] = request;
            try {
                const count = await fetchUnseenCount(repo?.workspace.id ?? id, repo ? { baseUrl } : undefined);
                if (seenRequestsRef.current[id] === request && (!repo || reposRef.current.some(current =>
                    getRepoSelectionId(current) === id
                    && (isRemoteWorkspace(current.workspace) ? current.workspace.baseUrl : undefined) === baseUrl))) {
                    setUnseenCounts(prev => ({ ...prev, [id]: count }));
                }
            } catch (err) {
                console.warn('Could not refresh conversation unread count', err);
            }
        }));
    }, []);

    useEffect(() => {
        const onChanged = (event: Event) => {
            const detail = (event as CustomEvent<SeenStateChange>).detail;
            if (!detail?.workspaceId) return;
            const targets = reposRef.current.filter(repo => repo.workspace.id === detail.workspaceId
                && (isRemoteWorkspace(repo.workspace) ? repo.workspace.baseUrl : undefined) === detail.baseUrl);
            void refreshUnseenCounts(targets.map(getRepoSelectionId));
        };
        window.addEventListener(SEEN_STATE_CHANGED_EVENT, onChanged);
        return () => {
            window.removeEventListener(SEEN_STATE_CHANGED_EVENT, onChanged);
            seenRequestsRef.current = {};
        };
    }, [refreshUnseenCounts]);

    // Page-load badges: one ListRepos `badges` per server instead of an unread
    // and a Ralph request per repo; when it fails, the per-repo calls.
    const refreshBadges = useCallback(async (targets: RepoData[]) => {
        const byServer = new Map<string, RepoData[]>();
        for (const repo of targets) {
            const key = isRemoteWorkspace(repo.workspace) ? repo.workspace.baseUrl : '';
            byServer.set(key, [...(byServer.get(key) ?? []), repo]);
        }
        await Promise.all([...byServer].map(async ([baseUrl, repos]) => {
            const tokens = repos.map(repo => {
                const key = getRepoSelectionId(repo);
                const seen = (seenRequestsRef.current[key] ?? 0) + 1;
                const attention = (attentionRequestsRef.current[key] ?? 0) + 1;
                seenRequestsRef.current[key] = seen;
                attentionRequestsRef.current[key] = attention;
                return { repo, key, seen, attention };
            });
            let counts: Awaited<ReturnType<typeof fetchBadgeCounts>>;
            try {
                counts = await fetchBadgeCounts(baseUrl || undefined, repos.map(repo => repo.workspace.id));
            } catch (error) {
                console.warn('Could not load list badge counts', error);
            }
            if (!counts) {
                await Promise.all([refreshUnseenCounts(repos.map(getRepoSelectionId)), refreshRalphAttention(repos)]);
                return;
            }
            const unseen: Record<string, number> = {};
            const attention: Record<string, number> = {};
            for (const t of tokens) {
                const c = counts.get(t.repo.workspace.id);
                if (!c) continue;
                if (seenRequestsRef.current[t.key] === t.seen) unseen[t.key] = c.unread;
                if (attentionRequestsRef.current[t.key] === t.attention) attention[t.key] = c.ralphAwaitingInput;
            }
            setUnseenCounts(prev => ({ ...prev, ...unseen }));
            setRalphAttentionCounts(prev => ({ ...prev, ...attention }));
        }));
    }, [refreshUnseenCounts, refreshRalphAttention]);

    const fetchRepos = useCallback(async (trigger: GitInfoBatchTrigger = 'manual-refresh') => {
        const hadLoaded = loadedOnceRef.current;
        const selectionAtStart = selectedRepoIdRef.current;
        try {
            // Fetch local workspaces, process summaries, and remote-server
            // workspaces in parallel.
            const [workspaceRows, processRes, remoteAggregate] = await Promise.all([
                listWorkspacesWithPlanCounts(),
                listProcessSummaries().catch(() => null),
                aggregateRemoteWorkspaces({ includeGit: false }).catch((error: unknown): AggregatedRemoteWorkspaces => ({
                    sources: [],
                    workspaces: [],
                    groupWorkspaces: [],
                    gitInfo: {},
                    warnings: [
                        error instanceof Error
                            ? error.message
                            : 'Failed to load remote CoC workspaces',
                    ],
                    failures: [],
                })),
            ]);
            setRemoteWarnings(remoteAggregate.warnings);
            setTargetServerSources(remoteAggregate.sources);
            setRemoteGroupWorkspaces(remoteAggregate.groupWorkspaces ?? []);
            setRemoteFailures(remoteAggregate.failures ?? []);
            setSilentServers(previous => {
                const next = (remoteAggregate.failures ?? []).filter(failure => failure.unreachable).map(({ serverId, baseUrl }) => ({ serverId, baseUrl }));
                return previous.length === next.length && previous.every((entry, i) => entry.serverId === next[i].serverId && entry.baseUrl === next[i].baseUrl) ? previous : next;
            });
            const workspaces = workspaceRows?.workspaces;
            const planCounts = workspaceRows?.planCounts ?? {};
            if (!Array.isArray(workspaces)) {
                setLoadError(true);
                setLoading(false);
                return;
            }

            // Extract all summaries and seed AppContext (replaces App.tsx bootstrap responsibility)
            const allSummaries = processRes?.summaries ?? [];
            dispatch({ type: 'SET_PROCESSES', processes: allSummaries });

            // Hide virtual workspaces (e.g. global workspace) from repos grid
            const visibleWorkspaces = workspaces.filter((ws: any) => !ws.virtual);

            // Update global workspace list
            setLoadError(false);
            loadedOnceRef.current = true;
            dispatch({ type: 'WORKSPACES_LOADED', workspaces });
            // A bare id this server owns routes local even when a remote server
            // has a workspace with the same id (project ids are name slugs).
            registerLocalWorkspaceIds(workspaces.map((ws: any) => ws?.id).filter((id: unknown): id is string => typeof id === 'string'));

            // Per-workspace: Plans count came with the list; derive process stats from global data
            // A refresh keeps the git info it already has while the new one loads,
            // so the Git tab and branch chip do not vanish and come back.
            const previousGit = new Map(reposRef.current.map(repo => [getWorkspaceSelectionId(repo.workspace), repo.gitInfo]));
            const enriched: RepoData[] = visibleWorkspaces.map((ws: any) => {
                // Derive process stats by filtering global summaries
                const wsProcesses = allSummaries.filter((p: any) => p.workspaceId === ws.id);
                const stats = { success: 0, failed: 0, running: 0 };
                for (const p of wsProcesses) {
                    if (p.status === 'completed') stats.success++;
                    else if (p.status === 'failed') stats.failed++;
                    else if (p.status === 'running') stats.running++;
                }

                return {
                    workspace: ws,
                    gitInfo: previousGit.get(ws.id) ?? { isGitRepo: !!ws.isGitRepo, branch: null, dirty: false },
                    gitInfoLoading: true,
                    stats,
                    taskCount: planCounts[ws.id] ?? 0,
                };
            });

            // Topology never waits for Git; online clones load status independently.
            const remoteRepos = buildRemoteRepoData(remoteAggregate).map(repo => ({
                ...repo,
                gitInfo: previousGit.get(getWorkspaceSelectionId(repo.workspace)) ?? repo.gitInfo,
                gitInfoLoading: isRemoteWorkspace(repo.workspace) && !repo.workspace.remote.offline,
            }));
            const combined = remoteRepos.length > 0 ? [...enriched, ...remoteRepos] : enriched;

            // Render cards before reading Git status.
            reposRef.current = combined;
            setRepos(combined);
            setLoading(false);

            // Seed per-repo queue stats for card badges
            seedRepoQueueStats(combined);

            void afterOpenChat(() => refreshBadges(combined));

            // Clear selection if repo was removed.
            // Check against the full workspaces list (not enriched) so virtual
            // workspaces like My Work / My Life don't get deselected on refresh.
            // Remote workspaces are included so a selected remote clone survives a refresh.
            let selectedId = selectedRepoIdRef.current;
            // This snapshot cannot validate a selection made after its read began.
            const selectionChanged = hadLoaded && selectedId !== selectionAtStart;
            const legacyResolvedId = selectionChanged ? null : resolveLegacyPathOnlySelectionId(combined, selectedId);
            if (legacyResolvedId && selectedId) {
                const rewrittenHash = rewriteRepoHashSelectionId(location.hash, selectedId, legacyResolvedId);
                selectedId = legacyResolvedId;
                selectedRepoIdRef.current = legacyResolvedId;
                dispatch({ type: 'SET_SELECTED_REPO', id: legacyResolvedId });
                if (rewrittenHash && typeof window !== 'undefined') {
                    window.history.replaceState(null, '', rewrittenHash);
                }
            }
            const selectionStillPresent = selectedId
                ? parseRemoteCloneKey(selectedId)
                    ? Boolean(findRepoBySelectionId(remoteRepos, selectedId)
                        || remoteAggregate.groupWorkspaces.some(ws => getWorkspaceSelectionId(ws) === selectedId))
                    : workspaces.some((ws: any) => ws.id === selectedId)
                        || Boolean(findRepoBySelectionId(remoteRepos, selectedId))
                : true;
            if (!selectionStillPresent && !selectionChanged) {
                dispatch({ type: 'SET_SELECTED_REPO', id: null });
            }

            // Restore a persisted REMOTE-clone selection across reload (AC-08).
            // The remote workspace only appears after aggregation resolves, so we
            // re-apply the selection here, matching the persisted stable
            // { serverId, workspaceId } pair against the freshly-aggregated remote
            // workspaces. Resolution is via serverId (not baseUrl), so a clone whose
            // devtunnel port/baseUrl changed still resolves. We never hijack an
            // unrelated active selection: restore only when nothing is selected (or
            // the missing selection was just cleared above) or the current selection
            // already equals the resolved id. Local selection is untouched — the
            // persisted pair only ever covers remote clones.
            const resolvedRemoteId = resolvePersistedRemoteSelection(
                loadPersistedRemoteSelection(),
                remoteRepos.map(r => r.workspace),
            );
            if (resolvedRemoteId && !selectionChanged) {
                const current = selectionStillPresent ? selectedId : null;
                if (current === null || current === resolvedRemoteId) {
                    if (selectedId !== resolvedRemoteId) {
                        dispatch({ type: 'SET_SELECTED_REPO', id: resolvedRemoteId });
                    }
                }
            }

            // Seed the remembered workspace for display + switch-back (AC-03).
            // When a reload lands on a virtual scope (My Work / My Life) the active
            // selection is virtual, so `lastWorkspaceRepoId` would be empty and the
            // scope switcher would fall back to "Select repository". Resolve whichever
            // last-active workspace was persisted — the remote pair (already resolved
            // above) or the local id — against the freshly-aggregated repos and seed
            // it. The reducer only fills an empty slot, so a concrete active selection
            // (or an in-session pick) is never overridden. No composite ids: the local
            // key is a plain workspace id, the remote pair is the stable module pair.
            const rememberedWorkspaceId = resolvedRemoteId
                ?? resolvePersistedLocalWorkspace(loadPersistedLocalWorkspaceSelection(), combined);
            if (rememberedWorkspaceId) {
                dispatch({ type: 'SEED_LAST_WORKSPACE_REPO', id: rememberedWorkspaceId });
            }

            // Phase 2: Publish each owner's Git status as individual repos finish.
            gitInfoAbortRef.current?.abort();
            const abortController = new AbortController();
            gitInfoAbortRef.current = abortController;

            const byOwner = new Map<string, string[]>();
            for (const repo of combined) {
                if (isRemoteWorkspace(repo.workspace) && repo.workspace.remote.offline) continue;
                const baseUrl = isRemoteWorkspace(repo.workspace) ? repo.workspace.baseUrl : '';
                byOwner.set(baseUrl, [...(byOwner.get(baseUrl) ?? []), repo.workspace.id]);
            }
            void afterOpenChat(() => Promise.all([...byOwner].map(async ([baseUrl, ids]) => {
                try {
                    await listRepoGit(baseUrl ? getCocClientFor(baseUrl) : getSpaCocClient(), ids, {
                        signal: abortController.signal,
                        trigger,
                        onResult: (id, gitInfo) => {
                            setRepos(prev => prev.map(r => r.workspace.id === id
                                && (isRemoteWorkspace(r.workspace) ? r.workspace.baseUrl : '') === baseUrl
                                ? { ...r, gitInfo: gitInfo || undefined, gitInfoLoading: false }
                                : r));
                        },
                    });
                } catch {
                    if (abortController.signal.aborted) return;
                    setRepos(prev => prev.map(r => ids.includes(r.workspace.id)
                        && (isRemoteWorkspace(r.workspace) ? r.workspace.baseUrl : '') === baseUrl
                        ? { ...r, gitInfo: undefined, gitInfoLoading: false } : r));
                }
            })));
        } catch {
            // Keep the last good list; a failed refresh only sets the error flag.
            setLoadError(true);
            setRemoteWarnings([]);
            setLoading(false);
        }
    }, [dispatch, refreshBadges, seedRepoQueueStats]);

    // Process lifecycle events update AppContext directly. Derive card counts from
    // that live index instead of re-running workspace discovery or Git-info batches.
    useEffect(() => {
        setRepos(prev => prev.map(repo => {
            const processes = appState.processes.filter((process: any) => process.workspaceId === repo.workspace.id);
            const stats = { success: 0, failed: 0, running: 0 };
            for (const process of processes) {
                if (process.status === 'completed') stats.success++;
                else if (process.status === 'failed') stats.failed++;
                else if (process.status === 'running') stats.running++;
            }
            if (
                repo.stats?.success === stats.success
                && repo.stats?.failed === stats.failed
                && repo.stats?.running === stats.running
            ) return repo;
            return { ...repo, stats };
        }));
    }, [appState.processes]);

    // Targeted git-info refresh for a single workspace (on the server's git signal)
    const refreshGitInfoForWorkspace = useCallback((wsId: string, baseUrl?: string) => {
        const request = baseUrl
            ? getRepoGit(getCocClientFor(baseUrl), wsId)
            : getWorkspaceGitInfo(wsId);
        request
            .catch(() => null)
            .then((gitInfo: any) => {
                setRepos(prev => prev.map(r =>
                    r.workspace.id === wsId
                        && (!baseUrl || (isRemoteWorkspace(r.workspace) && r.workspace.baseUrl === baseUrl))
                        ? { ...r, gitInfo: gitInfo || undefined, gitInfoLoading: false }
                        : r
                ));
            });
    }, []);

    // Each repo publishes independently on its owning server.
    const refreshGitInfoForRepos = useCallback((targets: RepoData[]) => afterOpenChat(async () => {
        const byServer = new Map<string, string[]>();
        for (const repo of targets) {
            const key = isRemoteWorkspace(repo.workspace) ? repo.workspace.baseUrl : '';
            byServer.set(key, [...(byServer.get(key) ?? []), repo.workspace.id]);
        }
        await Promise.all([...byServer].map(async ([baseUrl, ids]) => {
            const client = baseUrl ? getCocClientFor(baseUrl) : getSpaCocClient();
            try {
                await listRepoGit(client, ids, {
                    onResult: (id, gitInfo) => setRepos(prev => prev.map(r => r.workspace.id === id
                        && (isRemoteWorkspace(r.workspace) ? r.workspace.baseUrl : '') === baseUrl
                        ? { ...r, gitInfo: gitInfo || undefined, gitInfoLoading: false } : r)),
                });
            } catch { /* keep the git info on screen */ }
        }));
    }), []);

    // Change signals from this server and every remote that owns a listed repo:
    // Git operations refresh that repo's git info, Ralph session changes its
    // attention badge, and repo list changes (topology, project order) the list.
    const remoteServersKey = useMemo(() => [...new Set(repos
        .map(repo => isRemoteWorkspace(repo.workspace) ? repo.workspace.baseUrl : undefined)
        .filter((baseUrl): baseUrl is string => !!baseUrl))].sort().join('|'), [repos]);
    const changeHandlersRef = useRef({ fetchRepos, refreshGitInfoForWorkspace, refreshGitInfoForRepos, refreshAttentionForEvent, refreshRalphAttention });
    changeHandlersRef.current = { fetchRepos, refreshGitInfoForWorkspace, refreshGitInfoForRepos, refreshAttentionForEvent, refreshRalphAttention };
    useEffect(() => {
        const handlers = () => changeHandlersRef.current;
        const reposOn = (baseUrl: string | undefined) => reposRef.current.filter(repo => baseUrl
            ? isRemoteWorkspace(repo.workspace) && repo.workspace.baseUrl === baseUrl
            : !isRemoteWorkspace(repo.workspace));
        const servers = [undefined, ...(remoteServersKey ? remoteServersKey.split('|') : [])];
        const stops = servers.flatMap(baseUrl => {
            const client = baseUrl ? getCocClientFor(baseUrl) : getSpaCocClient();
            return [
                subscribeServerChanges(client, 'git', workspaceIds => {
                    if (workspaceIds.length === 0) void handlers().refreshGitInfoForRepos(reposOn(baseUrl));
                    else for (const id of workspaceIds) handlers().refreshGitInfoForWorkspace(id, baseUrl);
                }),
                subscribeServerChanges(client, 'ralph', workspaceIds => {
                    if (workspaceIds.length === 0) void handlers().refreshRalphAttention(reposOn(baseUrl));
                    else for (const id of workspaceIds) handlers().refreshAttentionForEvent(id, baseUrl);
                }),
                subscribeServerChanges(client, 'repos', () => { handlers().fetchRepos('topology-change'); }),
                // A remote's changes while its stream was down were never signalled.
                ...(baseUrl ? [subscribeServerConnected(client, reconnect => { if (reconnect) void handlers().refreshRalphAttention(reposOn(baseUrl)); })] : []),
            ];
        });
        return () => { for (const stop of stops) stop(); };
    }, [remoteServersKey]);

    // Chats of this server: each changed chat's summary updates the in-memory
    // index (no repository rediscovery). A signal naming no chat (all chats
    // cleared, data imported) re-reads everything.
    useEffect(() => {
        const client = getSpaCocClient();
        const stops = [
            subscribeChatChanges(client, change => {
                if (change.removed) dispatch({ type: 'PROCESS_REMOVED', processId: change.id });
                else dispatch({ type: 'PROCESS_UPDATED', process: change.process });
            }),
            subscribeServerChanges(client, 'chats', (_workspaceIds, ids) => {
                if (ids.length === 0) changeHandlersRef.current.fetchRepos('reconnect');
            }),
        ];
        return () => { for (const stop of stops) stop(); };
    }, [dispatch]);

    // Read again what the first load missed: the project list and the runtime config. Keeps waiting if one still fails.
    const readFirstAgain = useCallback(async () => {
        await retryRuntimeConfig();
        // The WebSocket often connects while the first load is still running; that is not a failed load.
        if (firstLoadRef.current) {await firstLoadRef.current;}
        if (!loadedOnceRef.current) {await fetchRepos('reconnect');}
        setWaitingForServer(!loadedOnceRef.current || !runtimeConfigLoaded());
    }, [fetchRepos]);

    // /ws carries the browser-control and dashboard-discovery relays; its
    // reconnect (a restarted server) re-reads repositories and chats.
    const { connect, disconnect } = useWebSocket({
        browserRoutingRef: appState.selectedRepoId,
        discoveryRelay: true,
        onMessage: useCallback(() => {}, []),
        onConnect: useCallback(() => {
            setPageOriginObservation(value => value + 1);
            if (hasConnectedOnceRef.current) {
                fetchRepos('reconnect');
                return;
            }
            hasConnectedOnceRef.current = true;
            // The first connect after a failed first load: read what failed, once.
            if (!loadedOnceRef.current || !runtimeConfigLoaded()) {void readFirstAgain();}
        }, [fetchRepos, readFirstAgain]),
    });

    // Waiting for the server to answer after a failed first load: one small health check, waiting 5 s up
    // to 60 s between asks and not while the page is hidden. The server's first connect also ends the wait.
    useEffect(() => {
        if (!waitingForServer) {return undefined;}
        let cancelled = false;
        let wait = REMOTE_RETRY_FIRST_MS;
        let timer: ReturnType<typeof setTimeout>;
        const schedule = () => {
            timer = setTimeout(async () => {
                if (cancelled) {return;}
                if (!backgroundRefreshPaused() && await probeHealth(`${getApiBase()}/health`)) {
                    if (cancelled) {return;}
                    await readFirstAgain();
                    return;
                }
                if (cancelled) {return;}
                wait = Math.min(wait * 2, REMOTE_RETRY_MAX_MS);
                schedule();
            }, wait);
        };
        schedule();
        return () => { cancelled = true; clearTimeout(timer); };
    }, [waitingForServer, readFirstAgain]);

    // A server the registry calls online but that did not answer: ask it with one small request, waiting
    // 5 s up to 60 s between asks and not while the page is hidden. Reload everything once it answers.
    const silentKey = silentServers.map(entry => `${entry.serverId}@${entry.baseUrl}`).join('|');
    useEffect(() => {
        if (!silentKey) {return undefined;}
        const targets = silentServers;
        let cancelled = false;
        let wait = REMOTE_RETRY_FIRST_MS;
        let timer: ReturnType<typeof setTimeout>;
        const schedule = () => {
            timer = setTimeout(async () => {
                if (cancelled) {return;}
                if (backgroundRefreshPaused()) {schedule(); return;}
                const answers = await Promise.all(targets.map(target => probeRemoteServer(target.baseUrl)));
                if (cancelled) {return;}
                if (answers.some(Boolean)) {
                    await fetchRepos('reconnect');
                    if (cancelled) {return;}
                }
                wait = Math.min(wait * 2, REMOTE_RETRY_MAX_MS);
                schedule();
            }, wait);
        };
        schedule();
        return () => { cancelled = true; clearTimeout(timer); };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [silentKey, fetchRepos]);

    useEffect(() => {
        const firstLoad = fetchRepos('initial-topology-load').finally(() => {
            if (firstLoadRef.current === firstLoad) {firstLoadRef.current = undefined;}
        });
        firstLoadRef.current = firstLoad;
        void firstLoad.then(() => setWaitingForServer(!loadedOnceRef.current || !runtimeConfigLoaded()));
        connect();
        return () => {
            disconnect();
        };
    }, []);

    // Persist / clear the remote-clone selection as it changes (AC-08).
    // - Remote selection → persist the stable { serverId, workspaceId } pair.
    // - Known-LOCAL selection → clear any persisted remote pair so it can't fight
    //   the hash-restored local selection on the next reload.
    // - No selection yet, or an id not in the list yet (the cold-load window before
    //   aggregation) → do NOTHING, so the persisted pair survives for the restore
    //   step in fetchRepos. (Clearing on a null selection here would race the
    //   restore and wipe the pair before it can be read.)
    // Local behavior is otherwise unchanged: locals never write a remote pair; the
    // only extra action for a known-local selection is dropping a stale REMOTE key.
    useEffect(() => {
        const selectedId = appState.selectedRepoId;
        if (!selectedId) {
            setActiveCloneForRouting(null);
            return;
        }
        const selected = findRepoBySelectionId(repos, selectedId);
        if (!selected) {
            setActiveCloneForRouting(selectedId);
            return;
        }
        if (isRemoteWorkspace(selected.workspace)) {
            setActiveCloneForRouting(getRepoSelectionId(selected));
            persistRemoteSelection({
                serverId: selected.workspace.remote.serverId,
                workspaceId: selected.workspace.id,
            });
            // Last-active workspace is now this remote → drop any stale local key so
            // the two persisted "last workspace" hints stay mutually exclusive.
            clearPersistedLocalWorkspaceSelection();
        } else {
            setActiveCloneForRouting(selectedId);
            clearPersistedRemoteSelection();
            // Remember this local workspace as the last-active one so it survives a
            // reload onto a virtual scope (AC-03). Plain workspace id, not composite.
            persistLocalWorkspaceSelection(selected.workspace.id);
        }
    }, [appState.selectedRepoId, repos]);

    const badgeCounts = useMemo(() => {
        const combined: Record<string, number> = {};
        for (const repo of repos) {
            const key = getRepoSelectionId(repo);
            const unseen = unseenCounts[key] ?? unseenCounts[repo.workspace.id];
            combined[key] = (unseen ?? 0)
                + (ralphAttentionCounts[key] ?? 0);
        }
        for (const workspace of badgeGroups) {
            const key = getWorkspaceSelectionId(workspace);
            combined[key] = groupBadges[key]?.unread ?? 0;
        }
        return combined;
    }, [repos, unseenCounts, ralphAttentionCounts, badgeGroups, groupBadges]);
    const badgePartial = useMemo(() => Object.fromEntries(badgeGroups.map(workspace => {
        const key = getWorkspaceSelectionId(workspace);
        return [key, groupBadges[key]?.partial !== false
            || isRemoteWorkspace(workspace) && (workspace.remote.offline || workspace.remote.connection !== 'online')];
    })), [badgeGroups, groupBadges]);

    const value = useMemo<ReposContextValue>(
        () => ({ repos, loading, loadError, remoteWarnings, remoteGroupWorkspaces, remoteFailures, fetchRepos, unseenCounts, ralphAttentionCounts, badgeCounts, badgePartial, refreshUnseenCounts }),
        [repos, loading, loadError, remoteWarnings, remoteGroupWorkspaces, remoteFailures, fetchRepos, unseenCounts, ralphAttentionCounts, badgeCounts, badgePartial, refreshUnseenCounts]
    );

    return <ReposContext.Provider value={value}>
        {badgeGroups.map(workspace => <RepoGroupBadgeFeed key={getWorkspaceSelectionId(workspace)}
            workspace={workspace} onChange={updateGroupBadge} />)}
        {children}
    </ReposContext.Provider>;
}

// ── Hook ──────────────────────────────────────────────────────────────

export function useRepos(): ReposContextValue {
    const ctx = useContext(ReposContext);
    if (!ctx) throw new Error('useRepos must be used within ReposProvider');
    return ctx;
}

/**
 * Non-throwing variant: returns the repos context, or `null` when used outside a
 * ReposProvider (e.g. the pop-out chat window, which boots a minimal provider
 * stack). Callers degrade gracefully instead of crashing the subtree.
 */
export function useReposOptional(): ReposContextValue | null {
    return useContext(ReposContext);
}
