/**
 * projectPageLinks — repo page links (`#repos/<id>/notes/...`, `/explorer/...`, `/git`, `/terminal`, `/settings`,
 * `/schedules`, `/panel/pull-requests/...`) in the Projects look.
 *
 * The Projects look has no pages for them: a note, file, Git, Terminal or Settings page is a tab of the right panel.
 * So a link never navigates. In a chat it opens the tab in that chat's panel and leaves the chat as it is; opened on
 * its own it goes to the repo's project page and opens the tab there. The link's own repo owns the tab, whichever
 * project or server the open chat belongs to.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
    parseProjectPageLink,
    type ProjectPageLink,
} from '../../layout/dashboardRoutes';
import { isAdminShellHash } from '../../admin/adminDialogRoute';
import type { AppAction } from '../../contexts/AppContext';
import { explorerFileTabInput } from '../repo-detail/unified-right-panel/unifiedExplorerFiles';
import { WORKSPACE_SCOPE_KEY } from '../repo-detail/unified-right-panel/unifiedPanelTabsModel';
import { useUnifiedPanelState } from '../repo-detail/unified-right-panel/unifiedPanelStore';
import { openUnifiedPanelTab } from '../repo-detail/unified-right-panel/unifiedPanelOpen';
import { openWorkResourceRoute, rememberWorkResourceHistory, type WorkResourceHistoryEntry } from '../repo-detail/unified-right-panel/workResourceNavigation';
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

/**
 * The workspace whose panel-less project page a link has asked to show its panel. Such a page (a project of one repo,
 * no chat open) has no panel of its own; a link opening a tab there turns it on, and it goes away with the page or
 * with the last tab.
 */
let linkedPanelWorkspace: string | null = null;
const linkedPanelListeners = new Set<() => void>();
function setLinkedPanelWorkspace(workspaceId: string | null): void {
    if (linkedPanelWorkspace === workspaceId) return;
    linkedPanelWorkspace = workspaceId;
    linkedPanelListeners.forEach(listener => listener());
}

/** Whether a link has asked for `workspaceId`'s panel on its panel-less page, and has a tab still open in it. */
export function useLinkedProjectPanel(workspaceId: string, enabled: boolean): boolean {
    const asked = useSyncExternalStore(
        useCallback(listener => { linkedPanelListeners.add(listener); return () => { linkedPanelListeners.delete(listener); }; }, []),
        () => linkedPanelWorkspace === workspaceId,
    );
    const [panel] = useUnifiedPanelState(workspaceId);
    useEffect(() => () => { if (linkedPanelWorkspace === workspaceId) setLinkedPanelWorkspace(null); }, [workspaceId]);
    // The page has no chat, so its tabs are the workspace's own and the files filed under no chat.
    return enabled && asked && panel.workspaceTabs.length + (panel.chatTabs[WORKSPACE_SCOPE_KEY]?.length ?? 0) > 0;
}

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
    const kind = current?.route.kind;
    if (current && (kind === 'project' || kind === 'new-chat' || kind === 'remote-chat') && panel) {
        // The page on screen has a panel (a project of several repos, a thread beside it): the tab opens there and the
        // page stays, whichever repo the link names.
        return { scopeWorkspaceId: panel.workspaceId, chatId: panel.chatId, hash: current.hash, navigates: false };
    }
    if (current && kind === 'remote-chat') {
        // A thread without a panel (a repo project) cannot hold the tab: the thread stays and the link opens apart.
        return { scopeWorkspaceId: panelOwnerForSelection(link.selectionId, null).workspaceId, chatId: null, hash: current.hash, navigates: false, newTab: true };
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
export function openProjectPageLink(
    link: ProjectPageLink,
    plan: ProjectPageLinkPlan,
    dispatch?: (action: AppAction) => void,
    repoName?: string,
): void {
    const { target } = link;
    if (target.type === 'schedules') return;
    if (plan.newTab) {
        // Called while the URL still holds the link, before the hook puts the thread's hash back.
        window.open(window.location.href, '_blank', 'noopener');
        return;
    }
    if (target.type === 'work-resource') {
        openWorkResourceRoute({ ...target.route, scopeId: plan.scopeWorkspaceId }, plan.chatId);
        if (!projectPanelHost) setLinkedPanelWorkspace(plan.scopeWorkspaceId);
        return;
    }
    const owner = panelOwnerForSelection(link.selectionId, plan.chatId);
    const scopeWorkspaceId = plan.scopeWorkspaceId;
    const foreign = owner.workspaceId !== scopeWorkspaceId;
    // Settings show the panel's own project only: another repo's settings are not shown in the wrong repo's place.
    if (target.type === 'panel' && target.address.kind === 'settings' && foreign) {
        window.open(window.location.href, '_blank', 'noopener');
        return;
    }
    const repoLabel = foreign ? repoName ?? owner.workspaceId : undefined;
    if (target.type === 'file') {
        const input = explorerFileTabInput({ path: target.path }, {
            ownerWorkspaceId: owner.workspaceId,
            ownerRoutingRef: owner.routingRef,
            scopeWorkspaceId,
            ...(repoLabel ? { ownerLabel: repoLabel } : {}),
            chatId: plan.chatId,
        });
        if (input) openUnifiedPanelTab(scopeWorkspaceId, input);
        if (!projectPanelHost) setLinkedPanelWorkspace(scopeWorkspaceId);
        return;
    }
    const { address } = target;
    if (target.settingsSection) dispatch?.({ type: 'SET_SETTINGS_SECTION', section: target.settingsSection });
    const { kind, ...options } = address;
    openPanelWorkspaceResource(kind, owner, { ...options, scopeWorkspaceId, repoLabel });
    if (!projectPanelHost) setLinkedPanelWorkspace(scopeWorkspaceId);
}

/**
 * Handle page links as the hash changes. `ready(selectionId)` says the project page named by a link is on screen, so
 * the panel it opens exists to be revealed.
 */
export function useProjectPageLinks(
    dispatch: (action: AppAction) => void,
    shown: { selectionId: string | null; ready: boolean; nameFor?: (selectionId: string) => string | undefined },
): void {
    const last = useRef<{ hash: string; route: ShellRoute } | null>(null);
    const pending = useRef<{ link: ProjectPageLink; plan: ProjectPageLinkPlan } | null>(null);
    const handledHistory = useRef<WorkResourceHistoryEntry | null>(null);
    const [restored, setRestored] = useState<{ link: ProjectPageLink; plan: ProjectPageLinkPlan } | null>(null);
    const dispatchRef = useRef(dispatch);
    dispatchRef.current = dispatch;
    const nameForRef = useRef(shown.nameFor);
    nameForRef.current = shown.nameFor;

    useEffect(() => {
        const rememberPr = (linkHash: string, plan: ProjectPageLinkPlan) => {
            handledHistory.current = rememberWorkResourceHistory(linkHash, plan);
        };
        const handle = () => {
            const hash = window.location.hash;
            if (isAdminShellHash(hash)) return;
            const link = parseProjectPageLink(hash);
            if (!link) {
                last.current = { hash, route: parseShellRoute(hash) };
                const saved = window.history.state?.workResource as WorkResourceHistoryEntry | undefined;
                if (saved && saved.plan?.hash === hash && typeof saved.linkHash === 'string') {
                    if (handledHistory.current === saved) return;
                    handledHistory.current = saved;
                    const restoredLink = parseProjectPageLink(saved.linkHash);
                    if (restoredLink?.target.type === 'work-resource') setRestored({ link: restoredLink, plan: saved.plan });
                } else {
                    handledHistory.current = null;
                    setRestored(null);
                }
                return;
            }
            setRestored(null);
            const plan = planProjectPageLink(link, last.current);
            if (!plan.navigates) {
                openProjectPageLink(link, plan, dispatchRef.current, nameForRef.current?.(link.selectionId));
                if (link.target.type === 'work-resource' && !plan.newTab) rememberPr(hash, plan);
                else window.history.replaceState(null, '', plan.hash);
                return;
            }
            // The link replaces itself in the history, as the classic look's redirect does.
            pending.current = link.target.type === 'schedules' ? null : { link, plan };
            window.location.replace(plan.hash);
            if (link.target.type === 'work-resource') rememberPr(hash, plan);
        };
        handle();
        window.addEventListener('hashchange', handle);
        // PR history entries can share one page hash, so traversing them need not emit hashchange.
        window.addEventListener('popstate', handle);
        return () => {
            window.removeEventListener('hashchange', handle);
            window.removeEventListener('popstate', handle);
        };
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
        openProjectPageLink(next.link, next.plan, dispatchRef.current, nameForRef.current?.(next.link.selectionId));
    }, [shown.selectionId, shown.ready]);

    // Reload and Back/Forward restore the entry's PR after its hosting panel can hear the reveal.
    useEffect(() => {
        if (!restored || !shown.ready || window.location.hash !== restored.plan.hash) return;
        const route = parseShellRoute(restored.plan.hash);
        if (!('selectionId' in route) || shown.selectionId !== route.selectionId) return;
        setRestored(null);
        openProjectPageLink(restored.link, restored.plan, dispatchRef.current, nameForRef.current?.(restored.link.selectionId));
    }, [restored, shown.selectionId, shown.ready]);
}
