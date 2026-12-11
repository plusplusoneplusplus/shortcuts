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
 * A dropdown in the Git toolbar lists every member with its git status, so the
 * user switches repos inside the group without leaving the tab. The Git page
 * tab's right-click "Switch repository" submenu offers the same choice with the
 * same rules (`canSwitchRepoGroupGitMember`). Stale members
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

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RepoGitTab } from '../features/git/RepoGitTab';
import { RepoGroupGitMemberPicker } from './RepoGroupGitMemberPicker';
import { setGitPageMember, useGitPageTabAddress, useSplitGitPanel } from '../features/repo-detail/unified-right-panel/useSplitGitPanel';
import { pullAllRepoGroup, type RepoGroupMember, type RepoGroupPullResult } from './repoGroupService';
import { RepoGroupPullAllResults } from './RepoGroupPullAllResults';
import { routingRefForPanelOwner } from '../features/repo-detail/unified-right-panel/unifiedPanelOwnerRouting';
import { useRepoGroupMemberGitInfo } from './useRepoGroupMemberGitInfo';
import {
    canSwitchRepoGroupGitMember,
    healthyRepoGroupMembers,
    resolveRepoGroupGitMember,
    selectedRepoGroupGitMember,
    useRepoGroupGitMemberPreference,
} from './repoGroupGitMemberSelection';

export { healthyRepoGroupMembers, resolveRepoGroupGitMember } from './repoGroupGitMemberSelection';

export interface RepoGroupGitTabProps {
    /** The `group-<slug>` workspace id whose Git tab this is. */
    workspaceId: string;
    /** Qualified UI route and preference key; defaults to workspaceId locally. */
    selectionId?: string;
    /** Members as resolved by `GET /api/repo-groups/:id`; `undefined` = loading. */
    members: readonly RepoGroupMember[] | undefined;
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
        () => healthyRepoGroupMembers(members ?? []).map(member => member.workspaceId),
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

    // Badges for every member the picker can select, from one batch request.
    const gitInfo = useRepoGroupMemberGitInfo(healthyIds);

    /**
     * Switching member is a NAVIGATION, not a local state change: it opens the
     * new member's plain history, which clears the previous member's commit
     * and file before the keyed panel mounts.
     */
    const handleSelect = useCallback((memberId: string) => {
        if (!canSwitchRepoGroupGitMember(members, selectedId, memberId)) return;
        setPreferredId(memberId);
        if (rightPanel) canonicalizeToMember(memberId);
    }, [members, selectedId, setPreferredId, rightPanel, canonicalizeToMember]);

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

    const selectorRef = useRef<HTMLButtonElement | null>(null);
    const restoreSelectorFocus = useRef(false);
    // The keyed Git panel and its loading/error views remount the selector.
    // Carry keyboard focus with it so arrow-key navigation can continue.
    const setSelectorRef = useCallback((element: HTMLButtonElement | null) => {
        if (!element && selectorRef.current === document.activeElement) {
            restoreSelectorFocus.current = true;
        }
        selectorRef.current = element;
        if (element && restoreSelectorFocus.current) {
            element.focus();
            restoreSelectorFocus.current = false;
        }
    }, []);

    if (members === undefined) {
        return (
            <div className="text-xs text-[#848484] px-3 py-2" data-testid="repo-group-git-loading">
                Loading member repos…
            </div>
        );
    }

    const repositorySelector = (
        <RepoGroupGitMemberPicker
            members={members}
            selectedId={selectedId}
            onSelect={handleSelect}
            gitInfo={gitInfo}
            selectRef={setSelectorRef}
        />
    );

    return (
        <div
            className="relative flex flex-col h-full min-h-0 min-w-0 overflow-hidden"
            data-testid="repo-group-git-tab"
            data-group={workspaceId}
            data-member={selectedId ?? ''}
        >
            {pullAllResults && (
                <RepoGroupPullAllResults
                    results={pullAllResults}
                    gitInfo={gitInfo}
                    onSelect={handleSelect}
                    onClose={() => setPullAllResults(null)}
                />
            )}
            <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
                {selectedId ? (
                    <RepoGitTab
                        key={selectedId}
                        workspaceId={selectedId}
                        sourceSelectionId={routingRefForPanelOwner(selectionId, selectedId) ?? selectedId}
                        repositorySelector={repositorySelector}
                        pullAll={pullAll}
                        layout={layout}
                        detailContainer={rightPanel ? splitGitPanel.detailContainer : detailContainer}
                        detailActive={rightPanel ? splitGitPanel.detailActive : detailActive}
                        onActivateDetail={onActivateDetail}
                        onViewChange={splitGitPanel.onViewChange}
                        detailOpen={splitGitPanel.detailOpen}
                        restoreView={splitGitPanel.restoreView}
                        viewScopeKey={splitGitPanel.viewScopeKey}
                        reloadRequest={splitGitPanel.reloadRequest}
                        onDetailDirtyChange={splitGitPanel.onDetailDirtyChange}
                        onDetailRegisterSave={splitGitPanel.onDetailRegisterSave}
                        headerToolbarContainer={headerToolbarContainer}
                        active={active}
                    />
                ) : unavailableMemberId ? (
                    // The link names a repo this group cannot show. Keep the
                    // group open and the picker usable rather than silently
                    // resolving the commit against some other member's history.
                    <div
                        className="text-xs text-[#848484] px-3 py-2"
                        data-testid="repo-group-git-unavailable-member"
                        data-requested-member={unavailableMemberId}
                    >
                        {repositorySelector}
                        <p className="mt-2">
                            This link points at a repository that is no longer part of this project. Pick
                            one of its repositories to continue.
                        </p>
                    </div>
                ) : (
                    <div className="text-xs text-[#848484] px-3 py-2" data-testid="repo-group-git-empty">
                        {repositorySelector}
                        <p className="mt-2">This project has no usable member repo to show git history for.</p>
                    </div>
                )}
            </div>
        </div>
    );
}
