import { createContext, useCallback, useContext } from 'react';
import { buildWorkResourceHash, parseWorkResourceRoute, type WorkResourceKind, type WorkResourceRoute } from '../../../layout/workResourceRoute';
import { panelOwnerForSelection, panelWorkspaceResourceInput } from './unifiedPanelWorkspaceResources';
import { openTab, type UnifiedPanelTab } from './unifiedPanelTabsModel';
import { updateUnifiedPanelState } from './unifiedPanelOpen';
import { useUnifiedPanelHost } from './unifiedPanelHost';
import { openWorkspaceDock } from '../WorkspaceDockToggle';

/** The panel destination hidden behind a hosting page's address, including across reload and history traversal. */
export interface WorkResourceHistoryEntry {
    linkHash: string;
    plan: { hash: string; scopeWorkspaceId: string; chatId: string | null; navigates: boolean };
}

export function rememberWorkResourceHistory(linkHash: string, plan: WorkResourceHistoryEntry['plan']): WorkResourceHistoryEntry {
    window.history.replaceState({
        ...window.history.state,
        workResource: { linkHash, plan: { ...plan, navigates: false } } satisfies WorkResourceHistoryEntry,
    }, '', plan.hash);
    return window.history.state.workResource;
}

export function openWorkResourceRoute(route: WorkResourceRoute, chatId: string | null = null): void {
    const scope = panelOwnerForSelection(route.scopeId, chatId);
    const owner = panelOwnerForSelection(route.ownerId, chatId);
    updateUnifiedPanelState(scope.workspaceId, prev => openTab(prev, {
        ...panelWorkspaceResourceInput(route.kind, owner), workPath: route.path,
        ...(route.ownerId !== route.scopeId ? { repoLabel: owner.workspaceId } : {}),
    }));
    openWorkspaceDock(scope.workspaceId);
}
export const WorkResourceNavigationContext = createContext<{ scopeId: string; tab: UnifiedPanelTab } | null>(null);

/** Panel selection belongs to this descriptor, never the dashboard's global selection. */
export function useWorkResourceNavigation(kind: WorkResourceKind, ownerId: string) {
    const host = useUnifiedPanelHost();
    const context = useContext(WorkResourceNavigationContext);
    const scopeId = context?.scopeId ?? ownerId;
    const path = context?.tab.workPath;
    const hasPanelContext = context !== null;
    const navigate = useCallback((hash: string) => {
        const route = parseWorkResourceRoute(hash);
        if (!route) return;
        // Save the current view before the first navigation, too (for example a list opened from the + menu).
        if (hasPanelContext && !parseWorkResourceRoute(window.location.hash)) {
            rememberWorkResourceHistory(buildWorkResourceHash(scopeId, kind, ownerId, path ?? ''), {
                hash: window.location.hash,
                scopeWorkspaceId: host?.workspaceId ?? panelOwnerForSelection(scopeId, null).workspaceId,
                chatId: host?.chatId ?? null, navigates: false,
            });
        }
        // Links inside a member keep the group's hosting workspace.
        const next = { ...route, scopeId };
        openWorkResourceRoute(next, host?.chatId ?? null);
        window.location.hash = buildWorkResourceHash(scopeId, route.kind, route.ownerId, route.path);
    }, [scopeId, host?.workspaceId, host?.chatId, hasPanelContext, kind, ownerId, path]);
    return { path, navigate, listHash: buildWorkResourceHash(scopeId, kind, ownerId) };
}
