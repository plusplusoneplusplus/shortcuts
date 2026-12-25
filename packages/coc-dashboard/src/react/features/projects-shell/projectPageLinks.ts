/**
 * projectPageLinks — repo page links (`#repos/<id>/notes/...`, `/explorer/...`, `/git`, `/terminal`, `/settings`,
 * `/schedules`) in the Projects look.
 *
 * The Projects look has no pages for them: a note, file, Git, Terminal or Settings page is a tab of the right panel.
 * So a link never navigates. In a chat it opens the tab in that chat's panel and leaves the chat as it is; opened on
 * its own it goes to the repo's project page and opens the tab there. The link's own repo owns the tab, whichever
 * project or server the open chat belongs to.
 */

import { useEffect, useRef } from 'react';
import {
    parseProjectPageLink,
    type ProjectPageLink,
} from '../../layout/dashboardRoutes';
import { isAdminShellHash } from '../../admin/adminDialogRoute';
import type { AppAction } from '../../contexts/AppContext';
import { explorerFileTabInput } from '../repo-detail/unified-right-panel/unifiedExplorerFiles';
import { openUnifiedPanelTab } from '../repo-detail/unified-right-panel/unifiedPanelOpen';
import { openPanelWorkspaceResource, panelOwnerForSelection } from '../repo-detail/unified-right-panel/unifiedPanelWorkspaceResources';
import { encodeSegment } from '../../layout/routePath';
import {
    GLOBAL_WORKSPACE_ID,
    isGlobalSelection,
    parseShellRoute,
    projectHash,
    type ShellRoute,
} from './projectsModel';

/** A hash the Projects look hands to the right panel instead of routing to. */
export function isProjectPageLinkHash(hash: string | null | undefined): boolean {
    return !!hash && parseProjectPageLink(hash) !== null;
}

/** A hash that changes the shell's route: not an admin overlay and not a page link. */
export function isShellRouteHash(hash: string): boolean {
    return !isAdminShellHash(hash) && !isProjectPageLinkHash(hash);
}

export interface ProjectPageLinkPlan {
    /** The workspace whose panel shows the tab. */
    scopeWorkspaceId: string;
    /** The chat the panel follows, or null with no chat open. */
    chatId: string | null;
    /** Where the URL goes once the link is handled: the open page, or the repo's project page. */
    hash: string;
    /** Whether the link goes to another page first (the tab opens once that page shows). */
    navigates: boolean;
    /** The open thread has no panel that can hold the tab: the link's page opens in a new browser tab. */
    newTab?: boolean;
}

/** The panel a project page shows now, set by `ProjectView`: the scope and chat its tabs use. Null when it has none. */
export interface ProjectPanelHost { workspaceId: string; chatId: string | null }
let projectPanelHost: ProjectPanelHost | null = null;
export function setProjectPanelHost(host: ProjectPanelHost | null): void { projectPanelHost = host; }

/** The page a link to a schedule opens: the Scheduled page, which has no create or panel form to deep link. */
function scheduledHash(link: ProjectPageLink): string {
    return link.target.type === 'schedules' && link.target.scheduleId
        ? `#scheduled/${encodeSegment(link.selectionId)}/${encodeSegment(link.target.scheduleId)}`
        : '#scheduled';
}

/**
 * Where a link opens, given the route the shell showed before it (`current`, null when none). A chat keeps its own
 * panel; anything else goes to the link repo's project page.
 */
export function planProjectPageLink(
    link: ProjectPageLink,
    current: { hash: string; route: ShellRoute } | null,
    panel: ProjectPanelHost | null = projectPanelHost,
): ProjectPageLinkPlan {
    if (link.target.type === 'schedules') {
        return { scopeWorkspaceId: link.selectionId, chatId: null, hash: scheduledHash(link), navigates: true };
    }
    if (current?.route.kind === 'chat') {
        const { selectionId, taskId } = current.route;
        return {
            scopeWorkspaceId: isGlobalSelection(selectionId) ? GLOBAL_WORKSPACE_ID : panelOwnerForSelection(selectionId, taskId).workspaceId,
            chatId: taskId,
            hash: current.hash,
            navigates: false,
        };
    }
    if (current?.route.kind === 'remote-chat') {
        // A sandbox thread fills the center of a project page; the panel beside it is that page's own panel. A repo
        // project has none, and a page without a panel cannot hold the tab: the thread stays and the link opens apart.
        return panel
            ? { scopeWorkspaceId: panel.workspaceId, chatId: panel.chatId, hash: current.hash, navigates: false }
            : { scopeWorkspaceId: panelOwnerForSelection(link.selectionId, null).workspaceId, chatId: null, hash: current.hash, navigates: false, newTab: true };
    }
    const target = projectHash(link.selectionId);
    const here = current?.route.kind === 'project' || current?.route.kind === 'new-chat'
        ? current.route.selectionId === link.selectionId : false;
    return {
        scopeWorkspaceId: panelOwnerForSelection(link.selectionId, null).workspaceId,
        chatId: null,
        hash: here ? current!.hash : target,
        navigates: !here,
    };
}

/** Open the link's tab in the planned panel. Opening reveals the panel, over the chat on a phone. */
export function openProjectPageLink(link: ProjectPageLink, plan: ProjectPageLinkPlan, dispatch?: (action: AppAction) => void): void {
    const { target } = link;
    if (target.type === 'schedules') return;
    if (plan.newTab) {
        // Called while the URL still holds the link, before the hook puts the thread's hash back.
        window.open(window.location.href, '_blank', 'noopener');
        return;
    }
    const owner = panelOwnerForSelection(link.selectionId, plan.chatId);
    const scopeWorkspaceId = plan.scopeWorkspaceId;
    if (target.type === 'file') {
        const input = explorerFileTabInput({ path: target.path }, {
            ownerWorkspaceId: owner.workspaceId,
            ownerRoutingRef: owner.routingRef,
            scopeWorkspaceId,
            ...(owner.workspaceId !== scopeWorkspaceId ? { ownerLabel: owner.workspaceId } : {}),
            chatId: plan.chatId,
        });
        if (input) openUnifiedPanelTab(scopeWorkspaceId, input);
        return;
    }
    const { address } = target;
    if (target.settingsSection) dispatch?.({ type: 'SET_SETTINGS_SECTION', section: target.settingsSection });
    const { kind, ...options } = address;
    openPanelWorkspaceResource(kind, owner, { ...options, scopeWorkspaceId });
}

/**
 * Handle page links as the hash changes. `ready(selectionId)` says the project page named by a link is on screen, so
 * the panel it opens exists to be revealed.
 */
export function useProjectPageLinks(
    dispatch: (action: AppAction) => void,
    shown: { selectionId: string | null; ready: boolean },
): void {
    const last = useRef<{ hash: string; route: ShellRoute } | null>(null);
    const pending = useRef<{ link: ProjectPageLink; plan: ProjectPageLinkPlan } | null>(null);
    const dispatchRef = useRef(dispatch);
    dispatchRef.current = dispatch;

    useEffect(() => {
        const handle = () => {
            const hash = window.location.hash;
            if (isAdminShellHash(hash)) return;
            const link = parseProjectPageLink(hash);
            if (!link) {
                last.current = { hash, route: parseShellRoute(hash) };
                return;
            }
            const plan = planProjectPageLink(link, last.current);
            if (!plan.navigates) {
                openProjectPageLink(link, plan, dispatchRef.current);
                window.history.replaceState(null, '', plan.hash);
                return;
            }
            // The link replaces itself in the history, as the classic look's redirect does.
            pending.current = link.target.type === 'schedules' ? null : { link, plan };
            window.location.replace(plan.hash);
        };
        handle();
        window.addEventListener('hashchange', handle);
        return () => window.removeEventListener('hashchange', handle);
    }, []);

    // A link opened on its own waits for its project page: the panel's reveal is heard only once the page is mounted.
    useEffect(() => {
        const next = pending.current;
        if (!next) return;
        if (shown.selectionId !== next.link.selectionId) {
            if (shown.selectionId !== null) pending.current = null;
            return;
        }
        if (!shown.ready) return;
        pending.current = null;
        openProjectPageLink(next.link, next.plan, dispatchRef.current);
    }, [shown.selectionId, shown.ready]);
}
