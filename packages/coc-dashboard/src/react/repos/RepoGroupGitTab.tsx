/**
 * RepoGroupGitTab — the Git tab of a repo-group virtual workspace.
 *
 * A group is not a git repo itself (its root holds only `group.json`), so this
 * is a HOST, not a git implementation: it picks one member repo and renders the
 * ordinary single-repo `RepoGitTab` against that member's `workspaceId`. Every
 * git endpoint is already `/api/workspaces/:id/git*` and every git hook takes an
 * explicit workspace id, so full parity comes for free — including members owned
 * by a remote CoC server, which route through `useCocClient(workspaceId)`.
 *
 * The GROUP stays the selected page while you browse a member's history: the
 * workspace's single `coc://git` page tab carries the member as an explicit
 * `member/{memberId}` address segment, so a reopen or an external open names
 * the same repository even after the remembered member changes.
 *
 * A row of repo chips above the Git list (`RepoGroupGitMemberChips`) switches
 * members in one click, with git badges, Alt+1…9 / Alt+[ ] shortcuts and a
 * searchable "all repositories" picker at its end. The Git page tab's
 * right-click "Switch repository" submenu offers the same choice with the same
 * rules (`canSwitchRepoGroupGitMember`).
 *
 * Switching is meant to feel instant:
 *  - With a desktop panel, the last `KEEP_ALIVE_MEMBERS` visited members stay
 *    mounted (hidden, not unmounted), so switching back keeps their list,
 *    scroll and search, and no request is made.
 *  - Each member remembers what its Git page last showed; a switch lands there,
 *    or on Branch changes on a first visit (`repoGroupGitLandingView`).
 *  - Members are prefetched in the background once the tab is shown, and a
 *    chip prefetches its repo on hover, so a first visit draws from cache.
 *
 * Stale members
 * (`workspace-removed` / `path-missing`) are listed but disabled and are never
 * selected: they have no usable root path, so the host falls back to the first
 * healthy member.
 *
 * The pick is remembered per group id in the AppContext per-workspace memory
 * (`repoGroupGitMemberState`, persisted to localStorage), so a group entry with
 * no member named in the page's address lands on the same member. An explicit
 * member in the page's address always wins over that preference.
 *
 * The Pull split button's dropdown adds "Pull all N repos": one request to the
 * group's owning server pulls --rebase every live member (skipping dirty or
 * mid-operation trees), then a popover lists one result per repo. Clicking a
 * row switches the picker to that member.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { Repo } from '@plusplusoneplusplus/coc-api';
import { RepoGitTab } from '../features/git/RepoGitTab';
import { RepoGroupGitMemberChips } from './RepoGroupGitMemberChips';
import { useCocClient } from './cloneRouting';
import { prefetchRepoGitData } from '../features/git/repoGitTab/gitDataCacheEntries';
import { setGitPageLabel, setGitPageMember, useGitPageTabAddress, useSplitGitPanel } from '../features/repo-detail/unified-right-panel/useSplitGitPanel';
import { pullAllRepoGroup, type RepoGroupPullResult } from './repoGroupService';
import { RepoGroupPullAllResults } from './RepoGroupPullAllResults';
import { routingRefForPanelOwner } from '../features/repo-detail/unified-right-panel/unifiedPanelOwnerRouting';
import { useRepoGroupMemberGitInfo } from './useRepoGroupMemberGitInfo';
import {
    canSwitchRepoGroupGitMember,
    healthyRepoGroupMembers,
    rememberRepoGroupGitView,
    repoGroupGitLandingView,
    resolveRepoGroupGitMember,
    selectedRepoGroupGitMember,
    useRepoGroupGitMemberPreference,
} from './repoGroupGitMemberSelection';

/** Members whose Git list stays mounted (hidden) after a switch away. */
export const KEEP_ALIVE_MEMBERS = 4;
/** Members warmed in the background after the tab is first shown. */
const BACKGROUND_PREFETCH_MEMBERS = 8;
/** Wait before warming, then between members, so the shown repo reads first. */
const PREFETCH_START_MS = 1500;
const PREFETCH_STAGGER_MS = 400;

/**
 * Warms one member's first commit page and branch range through the member's
 * own routed client (a remote member reads its own server). Renders nothing.
 */
function RepoGitPrefetch({ workspaceId, delayMs }: { workspaceId: string; delayMs: number }) {
    const client = useCocClient(workspaceId);
    useEffect(() => {
        const timer = setTimeout(() => { void prefetchRepoGitData(client, workspaceId); }, delayMs);
        return () => clearTimeout(timer);
    }, [client, workspaceId, delayMs]);
    return null;
}

export { healthyRepoGroupMembers, resolveRepoGroupGitMember } from './repoGroupGitMemberSelection';

export interface RepoGroupGitTabProps {
    /** The `group-<slug>` workspace id whose Git tab this is. */
    workspaceId: string;
    /** Qualified UI route and preference key; defaults to workspaceId locally. */
    selectionId?: string;
    /** Members as resolved by `GET /api/repo-groups/:id`; `undefined` = loading. */
    members: readonly Repo[] | undefined;
    /**
     * Split-workspace wiring, forwarded verbatim to the hosted `RepoGitTab` so a
     * group's git list can live inside `SplitWorkspacePanel` exactly like a
     * repo's does (AC-06). On desktop, `rightPanel` routes detail into the
     * unified Git tab; mobile uses the supplied shared detail container.
     */
    layout?: 'split-workspace';
    /** Portal target for the git detail pane when `layout === 'split-workspace'`. */
    detailContainer?: HTMLElement | null;
    /** Only portal the detail while git holds the last click. */
    detailActive?: boolean;
    /** Fired when the user clicks in the git list. */
    onActivateDetail?: () => void;
    /** Desktop panel context; mobile continues to use the shared detail slot. */
    rightPanel?: { chatId: string | null; ownerRoutingRef: string | null };
    /** Portal target for the compact, hoisted git toolbar. */
    headerToolbarContainer?: HTMLElement | null;
    /** Whether the Git tab is displayed; forwarded to pause its timed refresh. */
    active?: boolean;
    /** The owning server's base URL for a remote group; omit for a local one. */
    baseUrl?: string;
}

export function RepoGroupGitTab({
    workspaceId,
    selectionId = workspaceId,
    members,
    layout,
    detailContainer,
    detailActive,
    onActivateDetail,
    rightPanel,
    headerToolbarContainer,
    active,
    baseUrl,
}: RepoGroupGitTabProps) {
    // What the user last picked, remembered across reloads. It is a
    // *preference*, not the answer: it only decides a route that never named a
    // member, and a member that goes stale (or leaves the group) falls back to
    // the first healthy one without the user re-picking.
    const [preferredId, setPreferredId] = useRepoGroupGitMemberPreference(selectionId);

    // The `coc://git` page's own current address, so an explicit member it
    // already names wins over the remembered preference — mirrors the old
    // explicit-URL-wins-over-preference rule, now scoped to one tab's address
    // instead of a global route. Pop-out shells and unit tests with no panel
    // simply never see an explicit member here.
    const explicitAddress = useGitPageTabAddress(workspaceId, rightPanel?.ownerRoutingRef);
    const explicitMemberId = explicitAddress?.gitMemberId ?? null;
    const gitPageOpen = explicitAddress !== null;

    const healthyIds = useMemo(
        () => healthyRepoGroupMembers(members ?? []).map(member => member.id),
        [members],
    );
    const membersLoaded = members !== undefined;
    const explicitMemberIsHealthy = !!explicitMemberId && healthyIds.includes(explicitMemberId);

    /**
     * The member to mount. An explicit member in the page's address wins
     * outright — it is either healthy (mount it) or unavailable (mount nothing
     * and say so). With no explicit member, the remembered preference decides,
     * and the effect below writes it into the page's address.
     */
    const selectedId = useMemo(
        () => selectedRepoGroupGitMember(members, explicitMemberId, preferredId),
        [explicitMemberId, members, preferredId],
    );
    const splitGitPanel = useSplitGitPanel({
        scopeWorkspaceId: workspaceId,
        ownerRoutingRef: rightPanel?.ownerRoutingRef,
        memberId: selectedId,
        enabled: !!rightPanel && layout === 'split-workspace' && membersLoaded,
    });

    /**
     * An explicitly requested member that is stale, removed, or not in the
     * group. A group with no healthy member at all is a different story — it
     * keeps its ordinary empty state rather than blaming the link.
     */
    const unavailableMemberId = membersLoaded && explicitMemberId && !explicitMemberIsHealthy && healthyIds.length > 0
        ? explicitMemberId
        : null;

    /**
     * Write the member into an open Git page's own address, in place — never
     * opening, focusing or revealing the page just because the group is shown.
     */
    const canonicalizeToMember = useCallback((memberId: string) => {
        setGitPageMember(workspaceId, rightPanel?.ownerRoutingRef, memberId);
    }, [workspaceId, rightPanel?.ownerRoutingRef]);

    // Membership is the only thing that can validate a member, so nothing is
    // selected, canonicalized or persisted until it has loaded.
    useEffect(() => {
        if (!membersLoaded || !rightPanel) return;
        if (explicitMemberId) {
            // A validated explicit member becomes the remembered choice.
            if (explicitMemberIsHealthy && preferredId !== explicitMemberId) setPreferredId(explicitMemberId);
            return;
        }
        // No member named yet: resolve one the same way the preference always
        // did, then make an open page's address say so.
        const resolved = resolveRepoGroupGitMember(members, preferredId);
        if (!resolved) return;
        if (gitPageOpen) canonicalizeToMember(resolved);
        if (preferredId !== resolved) setPreferredId(resolved);
    }, [
        membersLoaded, rightPanel, gitPageOpen, explicitMemberId, explicitMemberIsHealthy,
        members, preferredId, setPreferredId, canonicalizeToMember,
    ]);

    // What the page shows for its member is that member's remembered view, so
    // a later switch back lands on it (the detail's own writes land here too).
    const explicitView = explicitAddress?.view;
    useEffect(() => {
        if (explicitMemberId && explicitView) rememberRepoGroupGitView(workspaceId, explicitMemberId, explicitView);
    }, [workspaceId, explicitMemberId, explicitView]);

    // The Git page tab names the repo it shows ("Git · shortcuts").
    const selectedName = members?.find(member => member.id === selectedId)?.name || null;
    const pageAddressKey = explicitAddress ? JSON.stringify(explicitAddress) : null;
    useEffect(() => {
        if (!rightPanel || !pageAddressKey || !selectedName) return;
        setGitPageLabel(workspaceId, rightPanel.ownerRoutingRef, `Git · ${selectedName}`);
    }, [rightPanel, pageAddressKey, selectedName, workspaceId]);

    // Badges for every member the picker can select, from one batch request.
    const gitInfo = useRepoGroupMemberGitInfo(healthyIds);

    /**
     * Switching member is a NAVIGATION, not a local state change: the page's
     * address names the new member and the view it lands on (what it last
     * showed, else Branch changes).
     */
    const handleSelect = useCallback((memberId: string) => {
        if (!canSwitchRepoGroupGitMember(members, selectedId, memberId)) return;
        setPreferredId(memberId);
        if (rightPanel) setGitPageMember(workspaceId, rightPanel.ownerRoutingRef, memberId, repoGroupGitLandingView(workspaceId, memberId));
    }, [members, selectedId, setPreferredId, rightPanel, workspaceId]);

    /** Alt+1…9 picks a healthy member by position; Alt+[ / Alt+] cycle. */
    const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
        if (!event.altKey || event.ctrlKey || event.metaKey || healthyIds.length < 2) return;
        let target: string | undefined;
        const digit = /^Digit([1-9])$/.exec(event.code);
        if (digit) {
            target = healthyIds[Number(digit[1]) - 1];
        } else if (event.code === 'BracketLeft' || event.code === 'BracketRight') {
            const current = selectedId ? healthyIds.indexOf(selectedId) : -1;
            const step = event.code === 'BracketRight' ? 1 : -1;
            target = healthyIds[(current + step + healthyIds.length) % healthyIds.length];
        } else {
            return;
        }
        event.preventDefault();
        if (target) handleSelect(target);
    }, [healthyIds, selectedId, handleSelect]);

    // Members whose lists stay mounted, most recent first. Only a desktop
    // panel keeps them: its detail lives in the Git page, which the shown
    // member alone drives.
    const keepAlive = !!rightPanel;
    const [recentIds, setRecentIds] = useState<string[]>([]);
    useEffect(() => {
        if (!selectedId) return;
        setRecentIds(prev => prev[0] === selectedId ? prev : [selectedId, ...prev.filter(id => id !== selectedId)].slice(0, KEEP_ALIVE_MEMBERS));
    }, [selectedId]);
    const mountedIds = useMemo(() => {
        if (!selectedId) return [];
        if (!keepAlive) return [selectedId];
        const keep = new Set([selectedId, ...recentIds.filter(id => healthyIds.includes(id))].slice(0, KEEP_ALIVE_MEMBERS));
        // Group order, not recency, so a switch never moves a mounted list's DOM.
        return healthyIds.filter(id => keep.has(id));
    }, [keepAlive, selectedId, recentIds, healthyIds]);

    // A hidden list keeps the address props it last had as the shown one, so
    // hiding it never reads as an external open (which would reset its view).
    const frozenRef = useRef(new Map<string, { viewScopeKey?: string; restoreView?: typeof splitGitPanel.restoreView }>());
    if (selectedId) {
        frozenRef.current.set(selectedId, { viewScopeKey: splitGitPanel.viewScopeKey, restoreView: splitGitPanel.restoreView });
    }

    // Warm members in the background once the tab is shown, plus one on hover.
    const [hoveredId, setHoveredId] = useState<string | null>(null);
    const prefetchIds = useMemo(
        () => (active === false ? [] : healthyIds.filter(id => id !== selectedId).slice(0, BACKGROUND_PREFETCH_MEMBERS)),
        [active, healthyIds, selectedId],
    );

    const [pullAllRunning, setPullAllRunning] = useState(false);
    const [pullAllResults, setPullAllResults] = useState<readonly RepoGroupPullResult[] | null>(null);
    const runPullAll = useCallback(async () => {
        setPullAllRunning(true);
        setPullAllResults(null);
        try {
            setPullAllResults((await pullAllRepoGroup(workspaceId, baseUrl)).results);
        } catch (err) {
            setPullAllResults([{
                workspaceId,
                name: 'Pull all',
                outcome: 'failed',
                message: err instanceof Error ? err.message : String(err),
            }]);
        } finally {
            setPullAllRunning(false);
        }
    }, [workspaceId, baseUrl]);
    const pullAll = useMemo(() => ({
        count: healthyIds.length,
        running: pullAllRunning,
        onClick: () => { void runPullAll(); },
    }), [healthyIds.length, pullAllRunning, runPullAll]);

    if (members === undefined) {
        return (
            <div className="text-xs text-[#848484] px-3 py-2" data-testid="repo-group-git-loading">
                Loading member repos…
            </div>
        );
    }

    const repositorySelector = (
        <RepoGroupGitMemberChips
            members={members}
            selectedId={selectedId}
            onSelect={handleSelect}
            onHover={setHoveredId}
            gitInfo={gitInfo}
        />
    );

    return (
        <div
            className="relative flex flex-col h-full min-h-0 min-w-0 overflow-hidden"
            data-testid="repo-group-git-tab"
            data-group={workspaceId}
            data-member={selectedId ?? ''}
            onKeyDown={handleKeyDown}
        >
            {prefetchIds.map((id, index) => (
                <RepoGitPrefetch key={id} workspaceId={id} delayMs={id === hoveredId ? 0 : PREFETCH_START_MS + index * PREFETCH_STAGGER_MS} />
            ))}
            {hoveredId && !prefetchIds.includes(hoveredId) && hoveredId !== selectedId && (
                <RepoGitPrefetch key={`hover:${hoveredId}`} workspaceId={hoveredId} delayMs={0} />
            )}
            {repositorySelector}
            {pullAllResults && (
                <RepoGroupPullAllResults
                    results={pullAllResults}
                    gitInfo={gitInfo}
                    onSelect={handleSelect}
                    onClose={() => setPullAllResults(null)}
                />
            )}
            <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
                {selectedId ? mountedIds.map(memberId => {
                    const shown = memberId === selectedId;
                    const frozen = frozenRef.current.get(memberId);
                    return (
                        <div
                            key={memberId}
                            className="h-full min-h-0 min-w-0"
                            style={shown ? undefined : { display: 'none' }}
                            data-testid={`repo-group-git-member-pane-${memberId}`}
                            data-shown={shown ? 'true' : 'false'}
                        >
                            <RepoGitTab
                                workspaceId={memberId}
                                sourceSelectionId={routingRefForPanelOwner(selectionId, memberId) ?? memberId}
                                pullAll={pullAll}
                                layout={layout}
                                detailContainer={shown ? (rightPanel ? splitGitPanel.detailContainer : detailContainer) : null}
                                detailActive={shown ? (rightPanel ? splitGitPanel.detailActive : detailActive) : false}
                                onActivateDetail={shown ? onActivateDetail : undefined}
                                onViewChange={shown ? splitGitPanel.onViewChange : undefined}
                                detailOpen={shown ? splitGitPanel.detailOpen : undefined}
                                restoreView={shown ? splitGitPanel.restoreView : frozen?.restoreView}
                                viewScopeKey={shown ? splitGitPanel.viewScopeKey : frozen?.viewScopeKey}
                                reloadRequest={splitGitPanel.reloadRequest}
                                onDetailDirtyChange={shown ? splitGitPanel.onDetailDirtyChange : undefined}
                                onDetailRegisterSave={shown ? splitGitPanel.onDetailRegisterSave : undefined}
                                headerToolbarContainer={shown ? headerToolbarContainer : undefined}
                                active={shown ? active : false}
                            />
                        </div>
                    );
                }) : unavailableMemberId ? (
                    // The link names a repo this group cannot show. Keep the
                    // group open and the picker usable rather than silently
                    // resolving the commit against some other member's history.
                    <div
                        className="text-xs text-[#848484] px-3 py-2"
                        data-testid="repo-group-git-unavailable-member"
                        data-requested-member={unavailableMemberId}
                    >
                        <p>
                            This link points at a repository that is no longer part of this project. Pick
                            one of its repositories to continue.
                        </p>
                    </div>
                ) : (
                    <div className="text-xs text-[#848484] px-3 py-2" data-testid="repo-group-git-empty">
                        <p>This project has no usable member repo to show git history for.</p>
                    </div>
                )}
            </div>
        </div>
    );
}
