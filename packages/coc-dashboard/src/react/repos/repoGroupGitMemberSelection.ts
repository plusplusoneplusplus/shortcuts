/**
 * Which member a repo group's Git page shows, and when a pick may switch it.
 * Shared by the Git toolbar's member picker (`RepoGroupGitTab`) and the Git
 * page tab's "Switch repository" context submenu so both follow one rule set.
 */

import { useCallback, useState } from 'react';
import { useAppOptional } from '../contexts/AppContext';
import type { RepoGroupMember } from './repoGroupService';
import type { PersistedGitView } from '../features/git/repoGitTab/types';

/** Members that can actually back a git panel: registered and present on disk. */
export function healthyRepoGroupMembers(members: readonly RepoGroupMember[]): RepoGroupMember[] {
    return members.filter(member => !member.stale);
}

/**
 * Resolve which member the git panel should show. `preferred` is honoured only
 * when it is still a healthy member of the group; otherwise the first healthy
 * member wins, and `undefined` means "nothing to show".
 */
export function resolveRepoGroupGitMember(
    members: readonly RepoGroupMember[] | undefined,
    preferred: string | null | undefined,
): string | undefined {
    const healthy = healthyRepoGroupMembers(members ?? []);
    if (preferred && healthy.some(member => member.workspaceId === preferred)) return preferred;
    return healthy[0]?.workspaceId;
}

/**
 * The member a group's Git page shows: an explicit member in the page's address
 * wins outright (and shows nothing when it is not a healthy member); with none,
 * the remembered preference decides.
 */
export function selectedRepoGroupGitMember(
    members: readonly RepoGroupMember[] | undefined,
    explicitMemberId: string | null | undefined,
    preferred: string | null | undefined,
): string | undefined {
    if (explicitMemberId) {
        return healthyRepoGroupMembers(members ?? []).some(member => member.workspaceId === explicitMemberId)
            ? explicitMemberId
            : undefined;
    }
    return resolveRepoGroupGitMember(members, preferred);
}

/** A pick switches the Git page only when it names another healthy member. */
export function canSwitchRepoGroupGitMember(
    members: readonly RepoGroupMember[] | undefined,
    selectedId: string | undefined,
    memberId: string,
): boolean {
    return memberId !== selectedId
        && healthyRepoGroupMembers(members ?? []).some(member => member.workspaceId === memberId);
}

/**
 * The remembered member pick for a group, backed by AppContext when it is
 * mounted and by local state otherwise (pop-out shells and unit tests render
 * this panel standalone, and a forgotten pick there is harmless).
 */
export function useRepoGroupGitMemberPreference(groupId: string): [string | null, (memberId: string) => void] {
    const app = useAppOptional();
    const [localPreferredId, setLocalPreferredId] = useState<string | null>(null);
    const dispatch = app?.dispatch;
    const persisted = app?.state.repoGroupGitMemberState?.[groupId] ?? null;
    const setPreferred = useCallback((memberId: string) => {
        setLocalPreferredId(memberId);
        dispatch?.({ type: 'SET_REPO_GROUP_GIT_MEMBER', groupId, memberId });
    }, [dispatch, groupId]);
    return [app ? persisted : localPreferredId, setPreferred];
}

/**
 * What each member's Git page last showed, per group (this session only), so
 * switching back to a repo reopens its commit or diff instead of an empty
 * detail. Keyed `<group workspace id>\n<member id>`.
 */
const rememberedMemberViews = new Map<string, PersistedGitView>();

function memberViewKey(groupWorkspaceId: string, memberId: string): string {
    return `${groupWorkspaceId}\n${memberId}`;
}

export function rememberRepoGroupGitView(groupWorkspaceId: string, memberId: string, view: PersistedGitView): void {
    rememberedMemberViews.set(memberViewKey(groupWorkspaceId, memberId), view);
}

/**
 * The view a switch to `memberId` lands on: what that repo last showed, or
 * Branch changes on a first visit (the commit picker lives there).
 */
export function repoGroupGitLandingView(groupWorkspaceId: string, memberId: string): PersistedGitView {
    return rememberedMemberViews.get(memberViewKey(groupWorkspaceId, memberId)) ?? { type: 'branch-range' };
}

/** Test hook: forget remembered member views. */
export function _clearRepoGroupGitViews(): void {
    rememberedMemberViews.clear();
}
