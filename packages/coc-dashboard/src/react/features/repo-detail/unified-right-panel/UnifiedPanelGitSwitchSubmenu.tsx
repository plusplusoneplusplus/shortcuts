/**
 * UnifiedPanelGitSwitchSubmenu — the body of a repo-group Git tab's "Switch
 * repository" submenu: every group member in group order, with the same
 * branch / dirty / ahead-behind badges as the Git toolbar's member picker.
 * Stale members are listed but disabled with their reason. Badges load from one
 * batch request when the submenu opens.
 */

import { useEffect, useMemo } from 'react';
import type { RepoGroupMember } from '../../../repos/repoGroupService';
import {
    BranchIcon,
    RepoGroupMemberGitStatus,
    repoGroupMemberLabel,
    repoGroupMemberStaleReason,
} from '../../../repos/RepoGroupGitMemberPicker';
import { useRepoGroupMemberGitInfo } from '../../../repos/useRepoGroupMemberGitInfo';
import { canSwitchRepoGroupGitMember, repoGroupGitLandingView, selectedRepoGroupGitMember } from '../../../repos/repoGroupGitMemberSelection';
import { cocPageKindOf, parseCocAddress } from './unifiedPanelAddresses';
import type { UnifiedPanelTab } from './unifiedPanelTabsModel';
import { setGitPageMember } from './useSplitGitPanel';

/** What a group Git tab's Switch repository submenu shows and does. */
export interface UnifiedPanelGitSwitchSource {
    /** Every group member, in group order. */
    members: readonly RepoGroupMember[];
    /** The member the Git page shows now; undefined when none is usable. */
    selectedId: string | undefined;
    /** Switch the Git page to a member (ignored for the current or a stale one). */
    select: (memberId: string) => void;
}

/**
 * The Switch repository source of a repo group's `coc://git` page tab, or null
 * for any other tab (a single repo has no `members`). The current member and a
 * pick follow the Git toolbar picker's rules: the page's explicit member wins
 * over the remembered preference, and a pick of another healthy member updates
 * that preference and points the page, in place, at what that member last
 * showed, or its Branch changes on a first visit. The Git page tab shows only
 * the detail, so landing on an empty "select a commit" state would leave no way
 * to reach the new member's commits; Branch changes carries the commit switcher.
 */
export function gitTabSwitchSource(
    tab: Pick<UnifiedPanelTab, 'ownerWorkspaceId' | 'ownerRoutingRef' | 'browserUrl'>,
    members: readonly RepoGroupMember[] | undefined,
    preferredId: string | null,
    setPreferred: (memberId: string) => void,
): UnifiedPanelGitSwitchSource | null {
    if (!members || cocPageKindOf(tab.browserUrl) !== 'git') return null;
    const address = parseCocAddress(tab.browserUrl ?? '');
    const explicitMemberId = 'error' in address || address.kind !== 'git' ? null : address.gitMemberId ?? null;
    const selectedId = selectedRepoGroupGitMember(members, explicitMemberId, preferredId);
    return {
        members,
        selectedId,
        select: memberId => {
            if (!canSwitchRepoGroupGitMember(members, selectedId, memberId)) return;
            setPreferred(memberId);
            setGitPageMember(tab.ownerWorkspaceId, tab.ownerRoutingRef, memberId, repoGroupGitLandingView(tab.ownerWorkspaceId, memberId));
        },
    };
}

const ITEM_CLASS = 'flex w-full max-w-[320px] items-center gap-1.5 border-none bg-transparent px-3 py-1 text-left';
const ENABLED_CLASS = 'cursor-pointer hover:bg-[#e8e8e8] focus:bg-[#e8e8e8] focus:outline-none dark:hover:bg-[#37373d] dark:focus:bg-[#37373d]';
const DISABLED_CLASS = 'cursor-default text-[#a0a0a0] dark:text-[#666]';

export function UnifiedPanelGitSwitchSubmenu({ source, onDone, onLayoutChange }: {
    source: UnifiedPanelGitSwitchSource;
    /** Close the whole menu after a pick. */
    onDone: () => void;
    /** Content changed size (badges arrived); the submenu re-measures its placement. */
    onLayoutChange: () => void;
}) {
    const healthyIds = useMemo(
        () => source.members.filter(member => !member.stale).map(member => member.workspaceId),
        [source.members],
    );
    const gitInfo = useRepoGroupMemberGitInfo(healthyIds);
    // Re-measure when the badges' content changes, not on every new object.
    const gitInfoKey = JSON.stringify(gitInfo);
    useEffect(() => { onLayoutChange(); }, [gitInfoKey, onLayoutChange]);

    return (
        <>
            {source.members.map(member => {
                const memberId = member.workspaceId;
                const checked = memberId === source.selectedId;
                const info = gitInfo[memberId];
                const label = repoGroupMemberLabel(member);
                return (
                    <button
                        key={memberId}
                        type="button"
                        role="menuitemradio"
                        aria-checked={checked}
                        disabled={member.stale}
                        aria-disabled={member.stale}
                        title={member.stale ? `${label} — ${repoGroupMemberStaleReason(member)}` : member.rootPath || label}
                        data-testid={`unified-panel-git-switch-member-${memberId}`}
                        onClick={() => {
                            if (member.stale) return;
                            source.select(memberId);
                            onDone();
                        }}
                        className={`${ITEM_CLASS} ${member.stale ? DISABLED_CLASS : ENABLED_CLASS}`}
                    >
                        <span aria-hidden="true" className="w-3 shrink-0 text-center font-semibold text-[#5b4bdb] dark:text-[#8577f5]">
                            {checked ? '✓' : ''}
                        </span>
                        <span className="min-w-0 truncate">{label}</span>
                        {member.stale ? (
                            <span className="shrink-0 text-[10px]" data-testid={`unified-panel-git-switch-stale-${memberId}`}>
                                {repoGroupMemberStaleReason(member)}
                            </span>
                        ) : (
                            <>
                                {info?.isGitRepo && info.branch && (
                                    <span className="flex min-w-0 shrink items-center gap-0.5 truncate text-[10px] text-[#616161] dark:text-[#aaa]">
                                        <BranchIcon />
                                        <span className="truncate">{info.branch}</span>
                                    </span>
                                )}
                                <RepoGroupMemberGitStatus memberId={memberId} gitInfo={gitInfo} />
                            </>
                        )}
                    </button>
                );
            })}
        </>
    );
}
