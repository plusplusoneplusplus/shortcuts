/** Which workspace and server each tab, menu entry and new resource of the panel belongs to. */

import { useCallback, useContext, useMemo } from 'react';
import { WorkspaceOwnerContext } from '../../../repos/workspaceOwnerContext';
import { chatCommitPanelTarget, gitTabOpenSource, gitTabOwnerClient, type UnifiedPanelGitOpenSource } from './panelGitCommit';
import { isRepoGroupWorkspaceId } from '../../../repos/virtualWorkspaceIds';
import { cocPageKindOf } from './unifiedPanelAddresses';
import { panelNotesInput, panelWorkspaceResourceInput } from './unifiedPanelWorkspaceResources';
import type { UnifiedPanelTab } from './unifiedPanelTabsModel';
import { gitTabSwitchSource, type UnifiedPanelGitSwitchSource } from './UnifiedPanelGitSwitchSubmenu';
import { routingRefForPanelOwner } from './unifiedPanelOwnerRouting';
import type { UnifiedRightPanelProps } from './UnifiedRightPanel';
import type { UnifiedPanelTabsApi } from './useUnifiedPanelTabs';

interface UsePanelOwnersOptions extends
    Pick<UnifiedRightPanelProps, 'workspaceId' | 'routingRef' | 'viewingChatOwner' | 'workspaceRootPath' | 'targets' | 'repoGroup' | 'appDispatch' | 'dock'>,
    Pick<UnifiedPanelTabsApi, 'tabs' | 'open' | 'activate'> {
    chatId: string | null;
}

export function usePanelOwners({
    workspaceId, routingRef, chatId, viewingChatOwner, workspaceRootPath, targets, repoGroup, appDispatch, dock, tabs, open, activate,
}: UsePanelOwnersOptions) {
    const { target } = dock;
    const targetOptions = targets ?? dock.targets;
    const workspaceOwner = useContext(WorkspaceOwnerContext);
    // A Git tab's Open submenu reads and opens on the tab's own owner; a group
    // tab without a member offers this panel's live members to choose from.
    const gitOpenSourceFor = useCallback((tab: UnifiedPanelTab): UnifiedPanelGitOpenSource | null => {
        if (!appDispatch || cocPageKindOf(tab.browserUrl) !== 'git') return null;
        const members = tab.ownerWorkspaceId === workspaceId && repoGroup
            ? targetOptions
                .filter(option => !option.disabled && !option.deprioritized && option.workspaceId !== workspaceId)
                .map(option => ({ workspaceId: option.workspaceId, label: option.label }))
            : [];
        const groupBaseUrl = repoGroup?.id === tab.ownerWorkspaceId ? repoGroup.baseUrl : undefined;
        const source = gitTabOpenSource(tab, members, appDispatch, gitTabOwnerClient(tab, workspaceOwner, groupBaseUrl));
        // An unchanged view does not refocus the Git tab, so show it explicitly.
        return { ...source, open: (owner, commit) => { activate(tab.id); source.open(owner, commit); } };
    }, [activate, appDispatch, repoGroup, targetOptions, workspaceId, workspaceOwner]);
    // A group's Git tab switches member in place from its context menu, with the
    // same rules and remembered preference as the Git toolbar's member picker.
    const gitSwitchSourceFor = useCallback((tab: UnifiedPanelTab): UnifiedPanelGitSwitchSource | null => (
        tab.ownerWorkspaceId === workspaceId && repoGroup?.onPreferGitMember
            ? gitTabSwitchSource(tab, repoGroup.members, repoGroup.preferredGitMemberId ?? null, repoGroup.onPreferGitMember)
            : null
    ), [repoGroup?.members, repoGroup?.preferredGitMemberId, repoGroup?.onPreferGitMember, workspaceId]);
    const targetLabel = useMemo(
        () => targetOptions.find(option => option.workspaceId === target)?.label,
        [targetOptions, target],
    );
    const targetRoutingRef = useMemo(
        () => routingRefForPanelOwner(routingRef, target),
        [routingRef, target],
    );
    // A web tab opened by hand belongs to the shown chat's owner: the session that chat's AI browser control is bound
    // to, so the agent can list it.
    const browserOwner = useMemo(() => {
        const ownerWorkspaceId = viewingChatOwner?.workspaceId
            ?? (viewingChatOwner === undefined && chatId ? workspaceId : target);
        const ownerRoutingRef = routingRefForPanelOwner(routingRef, ownerWorkspaceId);
        const label = targetOptions.find(option => option.workspaceId === ownerWorkspaceId)?.label;
        return {
            ownerWorkspaceId,
            ...(ownerRoutingRef === undefined ? {} : { ownerRoutingRef }),
            ...(ownerWorkspaceId !== workspaceId && label ? { repoLabel: label } : {}),
        };
    }, [viewingChatOwner, chatId, target, routingRef, targetOptions, workspaceId]);
    // The "+" menu's Git entry opens the target repo's branch changes. A group's own root names no repository, so it
    // opens the group's Git page, which shows its remembered member.
    const gitMenuTarget = useMemo(
        () => appDispatch ? chatCommitPanelTarget({ workspaceId, chatId, routingRef }, target) : null,
        [appDispatch, workspaceId, chatId, routingRef, target],
    );
    const groupRootGitAvailable = isRepoGroupWorkspaceId(workspaceId) && target === workspaceId;
    const rootPathForTab = useCallback(
        (tab: (typeof tabs)[number]) => (
            (tab.ownerRoutingRef ?? null) !== (routingRefForPanelOwner(routingRef, tab.ownerWorkspaceId) ?? null)
                ? undefined
                : tab.ownerWorkspaceId === workspaceId
                    ? workspaceRootPath
                    : targetOptions.find(option => option.workspaceId === tab.ownerWorkspaceId)?.rootPath
        ),
        [routingRef, targetOptions, workspaceId, workspaceRootPath],
    );
    const definitionPreviewOwners = useMemo(() => (
        repoGroup
            ? targetOptions
                .filter(option => !option.disabled && !option.deprioritized)
                .map(option => ({
                    workspaceId: option.workspaceId,
                    routingRef: routingRefForPanelOwner(routingRef, option.workspaceId),
                }))
            : undefined
    ), [repoGroup, targetOptions, routingRef]);

    // Pull Requests open against the dock's current target, and carry a repo label when that is not the panel's own
    // workspace (a group member or a remote clone) so two same-named tabs stay tellable apart.
    const openWorkspaceResource = useCallback((kind: 'notes' | 'pull-requests') => {
        if (kind === 'notes') {
            open(panelNotesInput({ workspaceId, routingRef: routingRef ?? null, chatId }));
            return;
        }
        open({ ...panelWorkspaceResourceInput(kind, { workspaceId: target, routingRef: targetRoutingRef ?? null, chatId }), ...(target !== workspaceId ? { repoLabel: targetLabel } : {}) });
    }, [open, workspaceId, target, targetLabel, chatId, targetRoutingRef, routingRef]);

    return {
        targetOptions, targetLabel, targetRoutingRef, browserOwner, definitionPreviewOwners, rootPathForTab,
        gitOpenSourceFor, gitSwitchSourceFor, gitMenuTarget, groupRootGitAvailable, openWorkspaceResource,
    };
}

export type PanelOwners = ReturnType<typeof usePanelOwners>;
