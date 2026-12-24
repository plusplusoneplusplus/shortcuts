import { useCallback } from 'react';
import { useWorkspaceNavigation } from './useWorkspaceNavigation';
import { MY_WORK_WORKSPACE_ID } from '../repos/MyWorkView';
import type { RepoSubTab } from '../types/dashboard';

/**
 * Shared navigation for the virtual scopes (My Work). Single source for the legacy 💼 TopBar toggle and the
 * ScopeSlideSwitcher segments.
 *
 * Each virtual scope is an independent navigation owner: switching to it restores *its own* remembered full route
 * (else its remembered top-level tab, else its first-visit landing tab) through the shared target-aware workspace
 * navigation. The landing tab is only a first-visit fallback — a remembered Activity, Git, Settings, Today, or deep
 * note route for that scope always wins, and the departing scope's active tab is never carried across.
 */
export function useScopeNavigation() {
    const { navigateToWorkspace } = useWorkspaceNavigation();

    const goToVirtual = useCallback((workspaceId: string, firstVisitTab: RepoSubTab) => {
        navigateToWorkspace(workspaceId, { firstVisitTab });
    }, [navigateToWorkspace]);

    const goToMyWork = useCallback(
        () => goToVirtual(MY_WORK_WORKSPACE_ID, 'today'),
        [goToVirtual],
    );

    return { goToMyWork };
}
