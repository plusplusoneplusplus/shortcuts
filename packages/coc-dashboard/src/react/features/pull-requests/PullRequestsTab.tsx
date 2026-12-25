import { decodeSegment } from '../../layout/routePath';
import { isRecord } from '../../utils/typeGuards';
import { useReposOptional } from '../../contexts/ReposContext';
import { useWorkspaceOwner } from '../../repos/workspaceOwnerContext';
import { useWorkspaceSettingsRepos } from '../repo-settings/workspaceSettingsClient';
import { routingRefForPanelOwner } from '../repo-detail/unified-right-panel/unifiedPanelOwnerRouting';
/**
 * PullRequestsTab — fetches and renders the redesigned "PR review command queue" left rail plus the PR detail / batch
 * panel right pane.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CocApiError } from '../../api/coc-client';
import type { RecentOpenedPullRequestEntry } from '@plusplusoneplusplus/coc-shared/coc';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { useCocClient } from '../../repos/cloneRouting';
import { resolveCanonicalOriginId } from '../../repos/originScope';
import { useApp } from '../../contexts/AppContext';
import { cn } from '../../ui';
import { useContainerCompact } from '../../hooks/ui/useContainerCompact';
import { useWorkResourceNavigation } from '../repo-detail/unified-right-panel/workResourceNavigation';
import { buildWorkResourceHash } from '../../layout/workResourceRoute';
import { useBreakpoint } from '../../hooks/ui/useBreakpoint';
import { useResizablePanel } from '../../hooks/ui/useResizablePanel';
import { useReviewTestingEnabled } from '../../hooks/feature-flags/useReviewTestingEnabled';
import { PullRequestDetail } from './PullRequestDetail';
import { ReviewTestingPanel } from './ReviewTestingPanel';
import { PullRequestRow } from './PullRequestRow';
import { PrQueueFilters } from './PrQueueFilters';
import { createPullRequestContextDragPayload } from '../chat/sessionContextDrag';

import { ProviderConfigPanel } from './ProviderConfigPanel';
import { BatchCommandPanel } from './BatchCommandPanel';
import {
    classifyPr,
    type AttentionGroup,
} from './pr-attention-groups';
import { buildQueueFilterCounts, matchesFilter, scopeForFilter } from './pr-derived-data';
import type { QueueFilter, QueueFilterCounts } from './pr-derived-data';
import {
    type PullRequest,
    type PrStatus,
} from './pr-utils';
import { sortPullRequestsByCreatedDesc } from '@plusplusoneplusplus/coc-shared/coc';
import { matchWorkspaceForPrUrl, parsePrInput, type WorkspaceLike } from './pr-open-utils';
import { prReads } from '../../api/pullRequests';
import { tr } from '../../../i18n';

export interface PullRequestsTabProps {
    repoId: string;
    workspaceId: string;
    /** Concrete clone owner used for selection attachment routing. */
    attachmentDestinationId?: string;
    remoteUrl?: string;
}

const PAGE_SIZE = 25;

interface PrListCacheEntry {
    prs: PullRequest[];
    skip: number;
    hasMore: boolean;
    fetchedAt: number | null;
}

const prListCache = new Map<string, PrListCacheEntry>();

function getPrSelectionId(pr: PullRequest): string {
    return String(pr.number ?? pr.id);
}

function formatFetchedAt(ts: number, now: number = Date.now()): string {
    const diffMs = now - ts;
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return tr('pullRequests.updatedJustNow');
    if (diffMin < 60) return tr('pullRequests.updatedDiffMinMinAgo', { diffMin });
    return tr('pullRequests.updatedDiffMinHrAgo', { diffMin: Math.floor(diffMin / 60) });
}

/** In place of a pull request's number in the address. */
const REVIEW_TESTING = 'review-testing';
const STATUS_FILTER: PrStatus = 'open';
const QUEUE_COLLAPSED_KEY = 'pr-queue-collapsed';
const QUEUE_COLLAPSED_WIDTH = 44;

function loadQueueCollapsed(): boolean {
    try {
        return localStorage.getItem(QUEUE_COLLAPSED_KEY) === 'true';
    } catch {
        return false;
    }
}

function persistQueueCollapsed(value: boolean): void {
    try {
        localStorage.setItem(QUEUE_COLLAPSED_KEY, String(value));
    } catch { /* ignore */ }
}

class PullRequestOpenError extends Error {
    readonly status: number | undefined;

    constructor(message: string, status?: number) {
        super(message);
        this.name = 'PullRequestOpenError';
        this.status = status;
    }
}

function extractRecentPrWebUrl(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;

    try {
        const parsed = new URL(trimmed);
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password) {
            return trimmed;
        }
    } catch {
        return undefined;
    }
    return undefined;
}

function buildRecentOpenedRecord(pr: unknown, prNumber: number): { number: number; title: string; webUrl?: string } {
    const record = isRecord(pr) ? pr : {};
    const rawTitle = record.title;
    const title = typeof rawTitle === 'string' && rawTitle.trim()
        ? rawTitle.trim()
        : tr('pullRequests.pullRequestPrNumber', { prNumber });
    const webUrl = extractRecentPrWebUrl(record.webUrl) ?? extractRecentPrWebUrl(record.url);
    return {
        number: prNumber,
        title,
        ...(webUrl ? { webUrl } : {}),
    };
}

export function PullRequestsTab({ repoId, workspaceId, attachmentDestinationId, remoteUrl }: PullRequestsTabProps) {
    const { state } = useApp();
    const reposContext = useReposOptional();
    const owner = useWorkspaceOwner(workspaceId);
    const serverRepos = useWorkspaceSettingsRepos(workspaceId, reposContext?.repos);
    const availableWorkspaces = useMemo<WorkspaceLike[]>(() => {
        if (!owner) return state.workspaces ?? [];
        const choices = serverRepos?.map(repo => ({ ...repo.workspace, remoteUrl: repo.gitInfo?.remoteUrl || repo.workspace.remoteUrl }))
            ?? (owner.baseUrl ? [] : state.workspaces ?? []);
        return choices.some(workspace => workspace.id === workspaceId)
            ? choices : [...choices, { id: workspaceId, remoteUrl }];
    }, [owner, serverRepos, state.workspaces, workspaceId, remoteUrl]);
    // Provider-backed PR list/detail calls use origin routes with explicit
    // selected-clone metadata; durable PR state shares the same origin key.
    const cloneClient = useCocClient(workspaceId);
    const originId = useMemo(
        () => resolveCanonicalOriginId({ workspaceId, remoteUrl }),
        [workspaceId, remoteUrl],
    );
    const [prs, setPrs] = useState<PullRequest[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [unconfigured, setUnconfigured] = useState<{ detected: string | null; remoteUrl?: string; noCredentials?: boolean } | null>(null);
    const [activeFilter, setActiveFilter] = useState<QueueFilter>('mine');
    const [searchText, setSearchText] = useState('');
    const [hasMore, setHasMore] = useState(false);
    const [fetchedAt, setFetchedAt] = useState<number | null>(null);
    const { isMobile: viewportMobile } = useBreakpoint();
    const { ref: containerRef, compact: isMobile } = useContainerCompact(viewportMobile);
    const routeOwner = attachmentDestinationId ?? workspaceId;
    const { path: panelPath, navigate, listHash } = useWorkResourceNavigation('pull-requests', routeOwner);
    const reviewTesting = useReviewTestingEnabled();
    const [selectedPrId, setSelectedPrId] = useState<string | number | null>(null);
    useEffect(() => {
        if (panelPath === undefined) return;
        setSelectedPrId(panelPath ? decodeSegment(panelPath.split('/')[0]) : null);
        setMobileShowDetail(Boolean(panelPath));
    }, [panelPath]);
    const { width: leftPanelWidth, isDragging, handleMouseDown, handleTouchStart } = useResizablePanel({
        initialWidth: 276,
        minWidth: 200,
        maxWidth: 600,
        storageKey: 'pr-left-panel-width',
    });
    const [mobileShowDetail, setMobileShowDetail] = useState(false);
    const [selectedPrIds, setSelectedPrIds] = useState<Set<string>>(new Set());
    const [anchorPrId, setAnchorPrId] = useState<string | null>(null);
    const [batchMode, setBatchMode] = useState(false);
    const [queueCollapsed, setQueueCollapsed] = useState<boolean>(() => loadQueueCollapsed());
    const [now, setNow] = useState(() => Date.now());

    // ── Open PR by number or URL ────────────────────────────────
    const [openPrInput, setOpenPrInput] = useState('');
    const [openPrError, setOpenPrError] = useState<string | null>(null);
    const [openPrLoading, setOpenPrLoading] = useState(false);
    const [recentOpenedPrs, setRecentOpenedPrs] = useState<RecentOpenedPullRequestEntry[]>([]);
    const [removingRecentKey, setRemovingRecentKey] = useState<string | null>(null);


    // Live ticker: refresh the "Updated X min ago" label every 30 s.
    useEffect(() => {
        const id = setInterval(() => setNow(Date.now()), 30_000);
        return () => clearInterval(id);
    }, []);

    const toggleQueueCollapsed= useCallback(() => {
        setQueueCollapsed(prev => {
            const next = !prev;
            persistQueueCollapsed(next);
            if (next) {
                setBatchMode(false);
                setSelectedPrIds(new Set());
                setAnchorPrId(null);
            }
            return next;
        });
    }, []);

    const skipRef = useRef(0);
    const abortRef = useRef<AbortController | null>(null);

    const effectiveScope = scopeForFilter(activeFilter);

    const cacheKey = useMemo(
        () => `${originId}|${STATUS_FILTER}|${effectiveScope}`,
        [originId, effectiveScope],
    );

    const fetchPrs = useCallback((reset = false, force = false) => {
        if (reset && !force) {
            const cached = prListCache.get(cacheKey);
            if (cached) {
                setPrs(cached.prs);
                skipRef.current = cached.skip;
                setHasMore(cached.hasMore);
                setFetchedAt(cached.fetchedAt);
                setError(null);
                setUnconfigured(null);
                setLoading(false);
                return;
            }
        }

        if (abortRef.current) abortRef.current.abort();
        const controller = new AbortController();
        abortRef.current = controller;

        const offset = reset ? 0 : skipRef.current;
        setLoading(true);
        if (reset) {
            setError(null);
            setUnconfigured(null);
            if (!force) {
                setPrs([]);
                skipRef.current = 0;
            }
        }

        prReads(cloneClient).listForOrigin(
            originId,
            {
                workspaceId,
                repoId,
                status: STATUS_FILTER,
                scope: effectiveScope,
                top: PAGE_SIZE,
                skip: offset,
                force: force || undefined,
            },
            { signal: controller.signal },
        )
            .then(data => {
                const newPrs = (data.pullRequests ?? []) as unknown as PullRequest[];
                const nextSkip = offset + newPrs.length;
                const nextHasMore = newPrs.length === PAGE_SIZE;
                const ts = data.fetchedAt ?? null;

                // Safety net: the server already orders by createdAt desc, but a provider
                // or cache path could hand back unsorted data.
                if (reset) {
                    const sorted = sortPullRequestsByCreatedDesc(newPrs);
                    setPrs(sorted);
                    prListCache.set(cacheKey, { prs: sorted, skip: nextSkip, hasMore: nextHasMore, fetchedAt: ts });
                } else {
                    setPrs(prev => {
                        const accumulated = sortPullRequestsByCreatedDesc([...prev, ...newPrs]);
                        prListCache.set(cacheKey, { prs: accumulated, skip: nextSkip, hasMore: nextHasMore, fetchedAt: ts });
                        return accumulated;
                    });
                }
                skipRef.current = nextSkip;
                setHasMore(nextHasMore);
                setFetchedAt(ts);
            })
            .catch(err => {
                if (err.name === 'AbortError') return;
                if (err instanceof CocApiError && err.status === 401) {
                    const body = err.body as Record<string, unknown> | undefined;
                    if (body?.error === 'unconfigured') {
                        setUnconfigured({ detected: (body.detected as string) ?? null, remoteUrl: body.remoteUrl as string | undefined });
                    } else if (body?.error === 'no-ado-credentials') {
                        setUnconfigured({ detected: 'ADO', noCredentials: true });
                    } else {
                        setError(err.message ?? tr('pullRequests.failedToLoadPullRequests'));
                    }
                } else {
                    setError(getSpaCocClientErrorMessage(err, tr('pullRequests.failedToLoadPullRequests')));
                }
            })
            .finally(() => setLoading(false));
    }, [repoId, workspaceId, originId, effectiveScope, cacheKey, cloneClient]);

    // Re-fetch from scratch whenever the active scope changes.
    useEffect(() => {
        fetchPrs(true);
    }, [fetchPrs]);

    useEffect(() => {
        let cancelled = false;
        setRecentOpenedPrs([]);
        prReads(cloneClient).listRecentOpenedForOrigin(originId, { workspaceId, repoId })
            .then(data => {
                if (!cancelled) {
                    setRecentOpenedPrs(data.entries ?? []);
                }
            })
            .catch(err => {
                if (!cancelled) {
                    console.warn('Failed to load recently opened pull requests', err);
                }
            });
        return () => { cancelled = true; };
    }, [repoId, workspaceId, originId, cloneClient]);

    const filteredBySearch = useMemo(() => {
        if (!searchText) return prs;
        const query = searchText.toLowerCase();
        return prs.filter(pr => pr.title.toLowerCase().includes(query));
    }, [prs, searchText]);

    const filteredByPill = useMemo(
        () => filteredBySearch.filter(pr => matchesFilter(pr, activeFilter)),
        [filteredBySearch, activeFilter],
    );

    const filterCounts: QueueFilterCounts = useMemo(() => {
        return buildQueueFilterCounts(filteredBySearch, { effectiveScope });
    }, [filteredBySearch, effectiveScope]);

    const selectedPrs = useMemo(
        () => prs.filter(pr => selectedPrIds.has(getPrSelectionId(pr))),
        [prs, selectedPrIds],
    );

    const dominantGroup = useMemo(() => {
        if (selectedPrs.length === 0) return undefined;
        const tally = new Map<AttentionGroup, number>();
        for (const pr of selectedPrs) {
            const group = classifyPr(pr);
            tally.set(group, (tally.get(group) ?? 0) + 1);
        }
        let bestGroup: AttentionGroup | undefined;
        let bestCount = -1;
        for (const [group, count] of tally) {
            if (count > bestCount) {
                bestGroup = group;
                bestCount = count;
            }
        }
        return bestGroup;
    }, [selectedPrs]);

    function handleFilterChange(next: QueueFilter) {
        setActiveFilter(next);
    }

    function handleToggleBatchMode() {
        setBatchMode(prev => {
            if (prev) {
                setSelectedPrIds(new Set());
                setAnchorPrId(null);
            }
            return !prev;
        });
    }

    function openDetail(id: string | number, path: string) {
        setSelectedPrId(id);
        navigate(buildWorkResourceHash(routeOwner, 'pull-requests', routeOwner, path));
        if (isMobile) setMobileShowDetail(true);
    }

    const openPullRequest = (number: string | number) => openDetail(number, `${number}/overview`);

    /** Navigate to a PR detail page after validating that the PR exists. */
    const openPrInRepo = useCallback(async (targetRepoId: string, targetWorkspaceId: string, prNumber: number): Promise<unknown> => {
        const targetWorkspace = availableWorkspaces.find((ws: WorkspaceLike) => ws.id === targetWorkspaceId);
        const targetOriginId = resolveCanonicalOriginId({
            workspaceId: targetWorkspaceId,
            remoteUrl: targetWorkspace?.remoteUrl ?? (targetWorkspaceId === workspaceId ? remoteUrl : undefined),
        });
        let pr: unknown;
        try {
            pr = await prReads(cloneClient).getForOrigin(targetOriginId, String(prNumber), {
                workspaceId: targetWorkspaceId,
                repoId: targetRepoId,
            });
        } catch (err) {
            if (err instanceof CocApiError && err.status === 404) {
                throw new PullRequestOpenError(tr('pullRequests.pullRequestPrNumberNotFound', { prNumber }), 404);
            }
            throw new PullRequestOpenError(getSpaCocClientErrorMessage(err, tr('pullRequests.failedToOpenPullRequestPrNumber', { prNumber })));
        }
        if (targetWorkspaceId === workspaceId) setSelectedPrId(prNumber);
        const targetOwner = routingRefForPanelOwner(routeOwner, targetWorkspaceId) ?? targetWorkspaceId;
        navigate(buildWorkResourceHash(targetOwner, 'pull-requests', targetOwner, `${prNumber}/overview`));
        if (isMobile) setMobileShowDetail(true);
        return pr;
    }, [isMobile, remoteUrl, availableWorkspaces, workspaceId, cloneClient, navigate, routeOwner]);

    const recordRecentOpenedPr = useCallback(async (
        targetRepoId: string,
        targetWorkspaceId: string,
        prNumber: number,
        pr: unknown,
    ) => {
        const targetWorkspace = availableWorkspaces.find((ws: WorkspaceLike) => ws.id === targetWorkspaceId);
        const targetOriginId = resolveCanonicalOriginId({
            workspaceId: targetWorkspaceId,
            remoteUrl: targetWorkspace?.remoteUrl ?? (targetWorkspaceId === workspaceId ? remoteUrl : undefined),
        });
        const data = await prReads(cloneClient).recordRecentOpenedForOrigin(
            targetOriginId,
            buildRecentOpenedRecord(pr, prNumber),
            { workspaceId: targetWorkspaceId, repoId: targetRepoId },
        );
        if (targetOriginId === originId) {
            setRecentOpenedPrs(data.entries ?? []);
        }
    }, [repoId, workspaceId, remoteUrl, originId, availableWorkspaces, cloneClient]);

    const removeRecentOpenedPr = useCallback(async (entry: RecentOpenedPullRequestEntry) => {
        const data = await prReads(cloneClient).removeRecentOpenedForOrigin(
            originId,
            entry.number,
            { workspaceId: entry.workspaceId, repoId: entry.repoId },
        );
        setRecentOpenedPrs(data.entries ?? []);
    }, [originId, cloneClient]);

    const handleRemoveRecentOpenedPr = useCallback(async (entry: RecentOpenedPullRequestEntry) => {
        const key = `${entry.workspaceId}:${entry.repoId}:${entry.number}`;
        if (removingRecentKey) return;
        setOpenPrError(null);
        setRemovingRecentKey(key);
        try {
            await removeRecentOpenedPr(entry);
        } catch (err) {
            setOpenPrError(err instanceof Error ? err.message : String(err));
        } finally {
            setRemovingRecentKey(null);
        }
    }, [removeRecentOpenedPr, removingRecentKey]);

    const handleRecentOpenedClick = useCallback(async (entry: RecentOpenedPullRequestEntry) => {
        if (openPrLoading) return;
        setOpenPrError(null);
        setOpenPrLoading(true);
        try {
            await openPrInRepo(entry.repoId, entry.workspaceId, entry.number);
        } catch (err) {
            setOpenPrError(err instanceof Error ? err.message : String(err));
            if (err instanceof PullRequestOpenError && err.status === 404) {
                try {
                    await removeRecentOpenedPr(entry);
                } catch (removeErr) {
                    console.warn('Failed to remove stale recently opened pull request', removeErr);
                }
            }
        } finally {
            setOpenPrLoading(false);
        }
    }, [openPrInRepo, openPrLoading, removeRecentOpenedPr]);

    const handleOpenPr = useCallback(async () => {
        if (openPrLoading) return;
        setOpenPrError(null);
        const parsed = parsePrInput(openPrInput);
        if (parsed.kind === 'invalid') {
            setOpenPrError(parsed.reason);
            return;
        }

        let targetRepoId: string;
        let targetWorkspaceId: string;
        let prNumber: number;
        if (parsed.kind === 'number') {
            targetRepoId = repoId;
            targetWorkspaceId = workspaceId;
            prNumber = parsed.number;
        } else {
            const ws = matchWorkspaceForPrUrl(
                availableWorkspaces,
                parsed,
            );
            if (!ws) {
                setOpenPrError(tr('pullRequests.repositoryIsNotRegisteredAsA'));
                return;
            }
            targetRepoId = ws.id;
            targetWorkspaceId = ws.id;
            prNumber = parsed.number;
        }

        setOpenPrLoading(true);
        try {
            const pr = await openPrInRepo(targetRepoId, targetWorkspaceId, prNumber);
            try {
                await recordRecentOpenedPr(targetRepoId, targetWorkspaceId, prNumber, pr);
            } catch (err) {
                setOpenPrError(getSpaCocClientErrorMessage(err, tr('pullRequests.openedPrButFailedToUpdate')));
            }
            setOpenPrInput('');
        } catch (err) {
            setOpenPrError(err instanceof Error ? err.message : String(err));
        } finally {
            setOpenPrLoading(false);
        }
    }, [openPrInput, openPrLoading, openPrInRepo, recordRecentOpenedPr, repoId, availableWorkspaces, workspaceId]);

    function handlePrSelect(id: string, checked: boolean, shiftKey: boolean, sectionPrs: PullRequest[]) {
        const sectionIds = sectionPrs.map(getPrSelectionId);
        const anchorIndex = anchorPrId === null ? -1 : sectionIds.indexOf(anchorPrId);
        const targetIndex = sectionIds.indexOf(id);
        const shouldSelectRange = shiftKey && anchorIndex !== -1 && targetIndex !== -1;

        setSelectedPrIds(prev => {
            const next = new Set(prev);
            if (shouldSelectRange) {
                const start = Math.min(anchorIndex, targetIndex);
                const end = Math.max(anchorIndex, targetIndex);
                for (const rangeId of sectionIds.slice(start, end + 1)) {
                    next.add(rangeId);
                }
            } else if (checked) {
                next.add(id);
            } else {
                next.delete(id);
            }
            return next;
        });

        if (!shouldSelectRange) {
            setAnchorPrId(id);
        }
    }

    const queueHeader = (
        <div
            className={cn(
                'flex shrink-0 items-center border-b border-gray-200 dark:border-gray-700',
                queueCollapsed
                    ? 'justify-center gap-0 px-1 py-1'
                    : 'gap-1.5 px-2.5 py-1',
            )}
            data-testid="pr-queue-header"
            data-collapsed={queueCollapsed}
        >
            {!queueCollapsed && (
                <span className="min-w-0 truncate text-xs font-semibold text-gray-900 dark:text-gray-100">
                    {tr('pullRequests.prQueue')}
                </span>
            )}
            {!queueCollapsed && fetchedAt != null && !loading && (
                <span className="min-w-0 truncate text-[10px] text-gray-400 dark:text-gray-500" data-testid="fetched-at">
                    · {formatFetchedAt(fetchedAt, now)}
                </span>
            )}
            {!queueCollapsed && <span className="flex-1" />}
            {!queueCollapsed && reviewTesting && (
                <button
                    type="button"
                    onClick={() => openDetail(REVIEW_TESTING, REVIEW_TESTING)}
                    aria-current={selectedPrId === REVIEW_TESTING ? 'page' : undefined}
                    data-testid="review-testing-open"
                    className={cn(
                        'tap-target shrink-0 rounded-md px-1.5 py-0.5 text-xs font-semibold hover:bg-gray-100 dark:hover:bg-gray-800',
                        selectedPrId === REVIEW_TESTING ? 'text-[#5b4bdb] dark:text-[#9d92f5]' : 'text-gray-600 dark:text-gray-300',
                    )}
                >
                    {tr('reviewTesting.title')}
                </button>
            )}
            <button
                type="button"
                onClick={toggleQueueCollapsed}
                aria-expanded={!queueCollapsed}
                aria-label={queueCollapsed ? tr('pullRequests.expandPrQueue') : tr('pullRequests.collapsePrQueue')}
                aria-controls="pr-queue-content"
                title={queueCollapsed ? tr('pullRequests.expandPrQueue') : tr('pullRequests.collapsePrQueue')}
                data-testid="pr-queue-toggle"
                className="tap-target inline-grid h-6 w-6 shrink-0 place-items-center rounded-md border border-gray-300 bg-white text-xs font-semibold text-gray-600 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
            >
                {queueCollapsed ? '>' : '<'}
            </button>
        </div>
    );

    const queuePanel = (
        <>
            {queueHeader}
            {!queueCollapsed && (
                <div
                    className="flex shrink-0 flex-col gap-1 border-b border-gray-200 px-2.5 py-1 dark:border-gray-700"
                    data-testid="pr-open-row"
                >
                    <div className="flex items-center gap-1.5">
                        <input
                            className="tap-target min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-1.5 py-0.5 text-xs text-gray-900 outline-none placeholder:text-gray-400 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/30 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
                            placeholder={tr('pullRequests.openPrByOrUrl')}
                            value={openPrInput}
                            disabled={openPrLoading}
                            onChange={e => {
                                setOpenPrInput(e.target.value);
                                if (openPrError) setOpenPrError(null);
                            }}
                            onKeyDown={e => {
                                if (e.key === 'Enter') {
                                    e.preventDefault();
                                    void handleOpenPr();
                                }
                            }}
                            data-testid="open-pr-input"
                        />
                        <button
                            type="button"
                            onClick={() => { void handleOpenPr(); }}
                            disabled={openPrLoading || openPrInput.trim().length === 0}
                            data-testid="open-pr-button"
                            className="tap-target inline-flex h-[22px] shrink-0 items-center rounded-md border border-blue-500 bg-blue-50 px-1.5 text-[11px] font-semibold text-blue-700 hover:bg-blue-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-blue-500 dark:bg-blue-900/30 dark:text-blue-300 dark:hover:bg-blue-900/50"
                        >
                            {openPrLoading ? tr('pullRequests.opening') : tr('common.open')}
                        </button>
                    </div>
                    {openPrError && (
                        <div
                            className="text-[11px] text-red-600 dark:text-red-400"
                            data-testid="open-pr-error"
                            role="alert"
                        >
                            {openPrError}
                        </div>
                    )}
                </div>
            )}
            {!queueCollapsed && recentOpenedPrs.length > 0 && (
                <div
                    className="flex shrink-0 flex-col gap-1 border-b border-gray-200 px-2.5 py-1 dark:border-gray-700"
                    data-testid="recent-opened-prs"
                >
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                        {tr('pullRequests.recentlyOpened')}
                    </div>
                    <div className="flex flex-col gap-0.5">
                        {recentOpenedPrs.map(entry => {
                            const entryKey = `${entry.workspaceId}:${entry.repoId}:${entry.number}`;
                            const isRemoving = removingRecentKey === entryKey;
                            return (
                                <div
                                    key={entryKey}
                                    className="group flex min-w-0 items-center rounded-md text-[11px] text-gray-700 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-800"
                                    data-testid="recent-opened-pr-row"
                                >
                                    <button
                                        type="button"
                                        onClick={() => { void handleRecentOpenedClick(entry); }}
                                        disabled={openPrLoading || isRemoving}
                                        title={tr('pullRequests.openPullRequestNumberTitle', { number: entry.number, title: entry.title })}
                                        aria-label={tr('pullRequests.openPullRequestNumberTitle', { number: entry.number, title: entry.title })}
                                        data-testid="recent-opened-pr-entry"
                                        className="tap-target flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left disabled:cursor-not-allowed disabled:opacity-60"
                                    >
                                        <span className="shrink-0 font-semibold text-blue-600 dark:text-blue-300">
                                            #{entry.number}
                                        </span>
                                        <span className="min-w-0 flex-1 truncate">
                                            {entry.title}
                                        </span>
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => { void handleRemoveRecentOpenedPr(entry); }}
                                        disabled={openPrLoading || isRemoving}
                                        title={tr('pullRequests.removePullRequestNumberFromRecently', { number: entry.number })}
                                        aria-label={tr('pullRequests.removePullRequestNumberFromRecently', { number: entry.number })}
                                        data-testid="recent-opened-pr-remove"
                                        className="tap-target mr-1 flex h-4 w-4 shrink-0 items-center justify-center rounded text-gray-400 opacity-0 transition-opacity hover:bg-gray-200 hover:text-gray-700 focus-visible:opacity-100 group-hover:opacity-100 disabled:cursor-not-allowed dark:text-gray-500 dark:hover:bg-gray-700 dark:hover:text-gray-200"
                                    >
                                        {isRemoving ? (
                                            <span className="text-[9px] leading-none">…</span>
                                        ) : (
                                            <svg
                                                width="10" height="10" viewBox="0 0 24 24"
                                                fill="none" stroke="currentColor" strokeWidth="2.5"
                                                strokeLinecap="round" strokeLinejoin="round"
                                                aria-hidden="true"
                                            >
                                                <path d="M18 6 6 18" />
                                                <path d="m6 6 12 12" />
                                            </svg>
                                        )}
                                    </button>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}
            {!queueCollapsed && (
                <div
                    className="flex shrink-0 items-center gap-1.5 border-b border-gray-200 px-2.5 py-1.5 dark:border-gray-700"
                    data-testid="pr-queue-toolbar"
                >
                    <input
                        className="tap-target min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-1.5 py-0.5 text-xs text-gray-900 outline-none placeholder:text-gray-400 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/30 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
                        placeholder={tr('pullRequests.searchPRs')}
                        value={searchText}
                        onChange={e => setSearchText(e.target.value)}
                        data-testid="search-input"
                    />
                    <button
                        type="button"
                        onClick={() => fetchPrs(true, true)}
                        disabled={loading}
                        title={tr('pullRequests.refreshPullRequests')}
                        data-testid="refresh-button"
                        className="tap-target inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md border border-gray-300 bg-white text-gray-600 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
                    >
                        <svg
                            className={loading ? 'animate-spin' : ''}
                            width="12" height="12" viewBox="0 0 24 24"
                            fill="none" stroke="currentColor" strokeWidth="2"
                            strokeLinecap="round" strokeLinejoin="round"
                        >
                            <path d="M21 2v6h-6" />
                            <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
                            <path d="M3 22v-6h6" />
                            <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
                        </svg>
                    </button>
                    <button
                        type="button"
                        onClick={handleToggleBatchMode}
                        aria-pressed={batchMode}
                        data-testid="select-mode-button"
                        className={cn(
                            'tap-target inline-flex h-[22px] shrink-0 items-center rounded-md border px-1.5 text-[11px] font-semibold transition-colors',
                            batchMode
                                ? 'border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300'
                                : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700',
                        )}
                    >
                        {batchMode ? tr('common.cancel') : tr('pullRequests.select')}
                    </button>
                </div>
            )}

            <div id="pr-queue-content" className="flex min-h-0 flex-1 flex-col">
                {!queueCollapsed && (
                    <PrQueueFilters
                        active={activeFilter}
                        counts={filterCounts}
                        onChange={handleFilterChange}
                    />
                )}

                {!queueCollapsed && batchMode && selectedPrIds.size > 0 && (
                    <div
                        className="flex items-center justify-between border-b border-blue-100 bg-blue-50 px-2.5 py-0.5 text-[11px] font-medium text-blue-700 dark:border-blue-800 dark:bg-blue-900/20 dark:text-blue-300"
                        data-testid="selection-count-bar"
                    >
                        <span>{tr('pullRequests.countPRsSelected', { count: selectedPrIds.size })}</span>
                        <button
                            className="text-xs text-blue-600 hover:underline dark:text-blue-400"
                            onClick={() => {
                                setSelectedPrIds(new Set());
                                setAnchorPrId(null);
                            }}
                            data-testid="clear-selection"
                        >
                            {tr('common.clear')}
                        </button>
                    </div>
                )}

                {!queueCollapsed && unconfigured && (
                    <ProviderConfigPanel
                        detected={unconfigured.detected}
                        remoteUrl={unconfigured.remoteUrl}
                        noCredentials={unconfigured.noCredentials}
                        onConfigured={() => fetchPrs(true)}
                    />
                )}

                {!queueCollapsed && error && (
                    <div className="px-4 py-2 text-sm text-red-500 dark:text-red-400" data-testid="error-message">
                        {error}
                    </div>
                )}

                {!queueCollapsed && loading && prs.length === 0 && (
                    <div className="flex items-center justify-center py-8" data-testid="loading-spinner">
                        <span className="text-sm text-gray-500">{tr('pullRequests.loadingPullRequests')}</span>
                    </div>
                )}

                <div className="flex-1 overflow-y-auto" data-testid="pr-list">
                    {!unconfigured && !(loading && prs.length === 0) && filteredByPill.length > 0 && (
                        filteredByPill.map(pr => {
                            const sessionContextPayload = createPullRequestContextDragPayload(pr, { activeWorkspaceId: workspaceId });
                            return (
                                <PullRequestRow
                                    key={pr.id}
                                    pr={pr}
                                    onClick={() => openPullRequest(pr.number ?? pr.id)}
                                    isSelected={selectedPrId != null && String(pr.number ?? pr.id) === String(selectedPrId)}
                                    isChecked={selectedPrIds.has(getPrSelectionId(pr))}
                                    onSelect={(id, checked, shiftKey) =>
                                        handlePrSelect(id, checked, shiftKey, filteredByPill)
                                    }
                                    batchMode={batchMode && !queueCollapsed}
                                    compact={queueCollapsed}
                                    sessionContextPayload={sessionContextPayload}
                                />
                            );
                        })
                    )}
                    {!queueCollapsed && !loading && !error && !unconfigured && prs.length > 0 && filteredByPill.length === 0 && (
                        <div className="px-4 py-6 text-center text-sm text-gray-500" data-testid="no-results">
                            {tr('pullRequests.noPullRequestsMatchYourFilters')}
                        </div>
                    )}
                    {!queueCollapsed && !loading && !error && !unconfigured && prs.length === 0 && (
                        <div className="pr-empty-state px-4 py-6 text-center text-sm text-gray-500" data-testid="empty-state">
                            {tr('pullRequests.noPullRequestsFound')}
                        </div>
                    )}
                </div>

                {!queueCollapsed && hasMore && !loading && (
                    <div className="border-t border-gray-200 px-2.5 py-1.5 dark:border-gray-700">
                        <button
                            className="w-full py-0.5 text-xs text-blue-600 hover:underline dark:text-blue-400"
                            onClick={() => fetchPrs(false)}
                            data-testid="load-more"
                        >
                            {tr('pullRequests.loadMore')}
                        </button>
                    </div>
                )}

                {!queueCollapsed && loading && prs.length > 0 && (
                    <div className="px-2.5 py-1.5 text-center text-xs text-gray-500" data-testid="loading-more">
                        {tr('common.loading')}
                    </div>
                )}


            </div>
        </>
    );

    const closeDetail = () => { setSelectedPrId(null); setMobileShowDetail(false); navigate(listHash); };
    const detailContent = batchMode && selectedPrIds.size > 0 ? (
        <BatchCommandPanel
            selectedPrIds={selectedPrIds}
            selectedPrs={selectedPrs}
            repoId={repoId}
            workspaceId={workspaceId}
            activeGroup={dominantGroup}
            onClearSelection={() => {
                setSelectedPrIds(new Set());
                setAnchorPrId(null);
            }}
        />
    ) : selectedPrId === REVIEW_TESTING && reviewTesting ? (
        <ReviewTestingPanel
            workspaceId={workspaceId}
            onOpenPullRequest={openPullRequest}
            onBack={isMobile ? closeDetail : undefined}
        />
    ) : selectedPrId != null && selectedPrId !== REVIEW_TESTING ? (
        <PullRequestDetail
            attachmentDestinationId={attachmentDestinationId}
            repoId={repoId}
            workspaceId={workspaceId}
            remoteUrl={remoteUrl}
            prId={selectedPrId}
            selectedTab={panelPath?.split('/')[1]}
            onNavigateTab={tab => navigate(buildWorkResourceHash(routeOwner, 'pull-requests', routeOwner, `${selectedPrId}/${tab}`))}
            onBack={closeDetail}
            isMobile={isMobile}
        />
    ) : (
        <div
            className="flex items-center justify-center h-full text-sm text-gray-500"
            data-testid="pr-empty-state"
        >
            {tr('pullRequests.selectAPullRequest')}
        </div>
    );

    if (isMobile) {
        return (
            <div className="flex flex-col h-full overflow-hidden" ref={containerRef} data-testid="pr-split-panel">
                {mobileShowDetail ? (
                    <div className="flex-1 flex flex-col overflow-hidden" data-testid="pr-detail-panel">
                        {detailContent}
                    </div>
                ) : (
                    <div className="flex-1 flex flex-col overflow-hidden bg-white dark:bg-gray-900" data-testid="pr-list-panel">
                        {queuePanel}
                    </div>
                )}
            </div>
        );
    }

    const effectiveLeftPanelWidth = queueCollapsed ? QUEUE_COLLAPSED_WIDTH : leftPanelWidth;

    return (
        <div className={cn('flex h-full overflow-hidden', isDragging && 'select-none')} ref={containerRef} data-testid="pr-split-panel">
            <div
                className="flex-shrink-0 border-r border-gray-200 flex flex-col overflow-hidden bg-white dark:border-gray-700 dark:bg-gray-900"
                style={{ width: effectiveLeftPanelWidth }}
                data-testid="pr-list-panel"
                data-collapsed={queueCollapsed}
            >
                {queuePanel}
            </div>

            {!queueCollapsed && (
                <div
                    className="flex items-center justify-center w-1 cursor-col-resize hover:bg-blue-400/30 active:bg-blue-400/50 transition-colors flex-shrink-0"
                    onMouseDown={handleMouseDown}
                    onTouchStart={handleTouchStart}
                    data-testid="pr-resize-handle"
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={tr('pullRequests.resizePullRequestsPanel')}
                    tabIndex={0}
                />
            )}

            <div className="flex-1 min-w-0 overflow-y-auto" data-testid="pr-detail-panel">
                {detailContent}
            </div>
        </div>
    );
}
