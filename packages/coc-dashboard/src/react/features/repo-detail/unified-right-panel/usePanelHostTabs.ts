/** Which host tab or Git page the panel shows, and what takes over from it. */

import { useCallback, useEffect, useRef, useState } from 'react';
import { subscribeWorkspaceDockReveal } from '../WorkspaceDockToggle';
import { setGitExplorerState } from './unifiedPanelTree';
import { cocPageKindOf, parseCocAddress } from './unifiedPanelAddresses';
import { onGitNavigatorDetailRequest } from './gitNavigatorContext';
import { WORKSPACE_SCOPE_KEY } from './unifiedPanelTabsModel';
import type { UnifiedRightPanelProps } from './UnifiedRightPanel';
import type { UnifiedPanelTabsApi } from './useUnifiedPanelTabs';

interface UsePanelHostTabsOptions extends
    Pick<UnifiedRightPanelProps, 'workspaceId' | 'hostTabs' | 'hostActiveRequest'>,
    Pick<UnifiedPanelTabsApi, 'state' | 'active' | 'activeId' | 'automationId'> {
    chatId: string | null;
    /** The host's own tabs keep the panel open, whatever the chat shows. */
    hostOwnsVisibility: boolean;
}

export function usePanelHostTabs({
    workspaceId, chatId, hostTabs, hostActiveRequest, hostOwnsVisibility, state, active, activeId, automationId,
}: UsePanelHostTabsOptions) {
    // Which host tab is selected, or null for the resource tab `activeId`.
    const [hostActiveId, setHostActiveId] = useState<string | null>(() => hostTabs?.[0]?.id ?? null);
    const [navigatorRequested, setNavigatorRequested] = useState(false);
    const hostActive = hostActiveId !== null && (hostTabs ?? []).some(tab => tab.id === hostActiveId) ? hostActiveId : null;
    const gitActive = hostActive === null && cocPageKindOf(active?.browserUrl) === 'git';
    const [gitExplorerOpen, setGitExplorerOpen] = useState(false);
    const [gitDetailOpen, setGitDetailOpen] = useState(() => {
        const address = parseCocAddress(active?.browserUrl ?? '');
        return 'kind' in address && address.kind === 'git' && !!address.view && address.view.type !== 'branch-range';
    });
    useEffect(() => {
        if (!gitActive) setGitExplorerOpen(false);
    }, [gitActive]);
    useEffect(() => {
        setGitExplorerState(workspaceId, gitActive, gitActive && gitExplorerOpen);
    }, [workspaceId, gitActive, gitExplorerOpen]);
    useEffect(() => () => setGitExplorerState(workspaceId, false, false), [workspaceId]);
    const openGitDetail = useCallback(() => setGitDetailOpen(true), []);
    useEffect(() => onGitNavigatorDetailRequest(workspaceId, openGitDetail), [workspaceId, openGitDetail]);
    const [visitedHostTabs, setVisitedHostTabs] = useState<ReadonlySet<string>>(() => new Set());
    const requestedHostSeq = hostActiveRequest?.seq;
    const requestedHostId = hostActiveRequest?.id;
    useEffect(() => {
        if (requestedHostId !== undefined) setHostActiveId(requestedHostId);
    }, [requestedHostSeq, requestedHostId]);
    useEffect(() => {
        if (hostActive !== null && !visitedHostTabs.has(hostActive)) setVisitedHostTabs(prev => new Set(prev).add(hostActive));
    }, [hostActive, visitedHostTabs]);
    // A resource shown from elsewhere (a chat link, the "+" menu, a reveal)
    // takes over from the host tab — but a chat switch alone does not.
    const rememberedId = state.activeByScope[chatId ?? WORKSPACE_SCOPE_KEY] ?? null;
    const hostSeen = useRef({ chatId, rememberedId });
    useEffect(() => {
        const prev = hostSeen.current;
        hostSeen.current = { chatId, rememberedId };
        // The always-there Automation tab loading in is not something the user opened.
        if (prev.chatId !== chatId || rememberedId === null || rememberedId !== activeId || rememberedId === automationId) return;
        if (prev.rememberedId !== rememberedId) {
            setNavigatorRequested(false);
            if (hostOwnsVisibility) setHostActiveId(null);
        }
    }, [hostOwnsVisibility, chatId, rememberedId, activeId, automationId]);
    useEffect(() => {
        return subscribeWorkspaceDockReveal(workspaceId, () => {
            setNavigatorRequested(false);
            if (hostOwnsVisibility) setHostActiveId(null);
        });
    }, [hostOwnsVisibility, workspaceId]);

    return {
        hostActive, setHostActiveId, visitedHostTabs, navigatorRequested, setNavigatorRequested,
        gitActive, gitExplorerOpen, setGitExplorerOpen, gitDetailOpen, setGitDetailOpen, openGitDetail,
    };
}

export type PanelHostTabs = ReturnType<typeof usePanelHostTabs>;
