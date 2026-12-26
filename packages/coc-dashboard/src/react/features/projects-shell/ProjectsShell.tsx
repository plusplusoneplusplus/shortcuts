import { requestNewChatFocus } from '../chat/newChatFocus';
/**
 * ProjectsShell — the "New look: Projects" dashboard shell (`features.projectsShell`), laid out like the Claude app.
 *
 * Chats are global by default: they live in CoC's built-in Global workspace.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ProjectListStatusContext, projectListState } from './ProjectListStatus';
import { useApp } from '../../contexts/AppContext';
import { useRepos } from '../../contexts/ReposContext';
import { startProjectNotifications } from './projectNotifications';
import { RemoteConnectionPoller } from '../remote-shell/RemoteConnectionPoller';
import { setProjectRouteForRouting } from '../../repos/cloneRegistry';
import { isRemoteRepo } from '../../repos/repoGrouping';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { useBreakpoint } from '../../hooks/ui/useBreakpoint';
import { isMacDesktopShell } from '../../hooks/ui/useDesktopShell';
import { cn } from '../../ui';
import { ProjectSidebar } from './ProjectSidebar';
import { TitleBarNav, readSidebarCollapsed, writeSidebarCollapsed } from './TitleBarNav';
import { AccountMenu } from './AccountMenu';
import { NavMenuButton, ProjectsNavMenuContext, type ProjectsNavMenu } from './ProjectsNavMenu';
import { NewProjectDialog } from './ProjectDialogs';
import { DeleteProjectDialog, ProjectAppearanceDialog, type ProjectMenuAction } from './ProjectMenu';
import { openProjectInNewWindow } from './openInNewWindow';
import { ProjectSettingsDialog } from './ProjectSettingsDialog';
import { ProjectInstructionsOpenerProvider } from '../chat/conversation/tool-calls/ProjectInstructionsLine';
import { deleteProject, moveProject, projectWorkspace, renameProject, saveProjectAppearance, setProjectArchived, setProjectPinned } from './projectActions';
import { ContextTab, ProjectView, type ChatScope } from './ProjectView';
import { ProjectImportDialog } from './ProjectImportDialog';
import { ProjectsListView } from './ProjectsListView';
import { InboxView, inboxAttentionCount, resolveSandboxInboxHref, useInbox, type InboxReadState } from './InboxView';
import { PluginsPanel } from '../../admin/plugins/PluginsPanel';
import '../../admin/admin-redesign.css';
import { useGlobalToast } from '../../contexts/ToastContext';
import { MessagesView, useMessagesUnread } from '../messages/MessagesView';
import { ScheduledView, type ScheduleTarget } from './ScheduledView';
import { SearchView } from './SearchView';
import { ArtifactsView, GLOBAL_ARTIFACT_SOURCE, projectSources, unreachableServers, type ArtifactSource } from './ArtifactsView';
import { useProjectChats } from './useProjectChats';
import { inboxReadSettled, mergeProjectStatuses, type ProjectStatus } from './projectStatus';
import { usePinnedThreads, type PinnedThread } from './usePinnedThreads';
import { setChatPinned } from '../../api/chatUpdates';
import { ProjectActivityFeed } from './ProjectActivityFeed';
import { DashboardChatReferenceRoute } from '../../layout/DashboardChatReferenceRoute';
import { ProcessLinkRoute } from '../../layout/ProcessLinkRoute';
import type { ProcessLinkTarget } from '../../shared/dashboard-discovery/process-link';
import {
    GLOBAL_WORKSPACE_ID,
    NEW_GLOBAL_CHAT_HASH,
    NO_PROJECT_OVERRIDES,
    applyProjectOverrides,
    buildProjectSections,
    effectivePinned,
    findProject,
    isGlobalSelection,
    isMarkedResolved,
    newChatHash,
    notifyThreadPinsChanged,
    parseShellRoute,
    pinKey,
    projectHash,
    readPinned,
    movedId,
    reorderedSortOrders,
    splitProjects,
    togglePinned,
    writePinned,
    type ProjectOverrides,
    type ShellProject,
    type ShellRoute,
} from './projectsModel';
import { isShellRouteHash, useProjectPageLinks } from './projectPageLinks';
import { reconnectServer } from '../../utils/serverRegistry';
import { getRemoteServerEntry } from '../remote-shell/remoteConnectionStatus';
import { tr } from '../../../i18n';

/**
 * The shell's route. Admin is an overlay over the current view, so an admin hash keeps the route underneath: the open
 * project and its lists stay as they were instead of switching to Home and reading everything again. A repo page link
 * (a note, a file...) opens in the panel and keeps the route too (see `useProjectPageLinks`).
 */
export function useShellRoute(): ShellRoute {
    const [hash, setHash] = useState(() => (isShellRouteHash(window.location.hash) ? window.location.hash : ''));
    useEffect(() => {
        const onChange = () => { if (isShellRouteHash(window.location.hash)) setHash(window.location.hash); };
        window.addEventListener('hashchange', onChange);
        return () => window.removeEventListener('hashchange', onChange);
    }, []);
    return useMemo(() => parseShellRoute(hash), [hash]);
}

const NO_REMOTE_FAILURES: never[] = [];

function PluginsPage() {
    const { addToast } = useGlobalToast();
    return <div className="flex h-full min-h-0 flex-col" data-testid="projects-plugins-view">
        <header className="border-b border-[#e0e0e0] px-6 py-4 dark:border-[#3c3c3c]"><h1 className="m-0 text-[22px] font-bold">{tr('projects.pluginsSkills')}</h1></header>
        <div className="admin-redesign min-h-0 flex-1"><div className="h-full overflow-auto p-6"><PluginsPanel addToast={addToast} /></div></div>
    </div>;
}

export function ProjectsShell({ onAdminOpen }: { onAdminOpen: () => void }) {
    const { state, dispatch } = useApp();
    const { repos, loading: reposLoading, loadError: reposLoadError = false, remoteGroupWorkspaces, remoteFailures = NO_REMOTE_FAILURES, fetchRepos } = useRepos();
    const listState = projectListState(reposLoading, reposLoadError);
    const retryProjectServer = useCallback(async (serverId?: string) => {
        const server = getRemoteServerEntry(serverId);
        try {
            if (serverId && server && server.kind !== 'url' && server.status !== 'connecting') {
                await reconnectServer(serverId);
            }
        } finally {
            await fetchRepos();
        }
    }, [fetchRepos]);
    const listStatus = useMemo(() => ({ state: listState, retry: retryProjectServer }), [listState, retryProjectServer]);
    const route = useShellRoute();
    const [newProjectOpen, setNewProjectOpen] = useState(false);
    /** The settings file that is being imported as a new project. */
    const [importFile, setImportFile] = useState<File | null>(null);
    const { isMobile } = useBreakpoint();
    const [drawerOpen, setDrawerOpen] = useState(false);
    // Project notifications (browser only; the desktop app shows its own).
    useEffect(() => startProjectNotifications(), []);
    // macOS desktop app: no native title bar (hiddenInset), so this shell must supply the drag area that moves the
    // window and zooms it on double-click.
    const macTitleBar = useMemo(() => isMacDesktopShell(), []);
    // Desktop: the title bar's sidebar button hides the left column; remembered per browser.
    const [sidebarCollapsed, setSidebarCollapsed] = useState(() => readSidebarCollapsed());
    const toggleSidebar = useCallback(() => {
        setSidebarCollapsed(prev => { writeSidebarCollapsed(!prev); return !prev; });
    }, []);

    // On phones the sidebar is a drawer; any navigation closes it.
    useEffect(() => { setDrawerOpen(false); }, [route]);
    useEffect(() => { if (!isMobile) {setDrawerOpen(false);} }, [isMobile]);
    // The button that opened the drawer gets focus back when it closes without navigating.
    const drawerOpenerRef = useRef<HTMLElement | null>(null);
    const closeDrawer = useCallback(() => {
        setDrawerOpen(false);
        const opener = drawerOpenerRef.current;
        (opener?.isConnected ? opener : document.querySelector<HTMLElement>('[data-testid="projects-menu-btn"]'))?.focus();
    }, []);
    useEffect(() => {
        if (!drawerOpen) return undefined;
        const onKey = (event: KeyboardEvent) => {
            // A menu or field inside the sidebar that used Escape keeps it.
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            event.preventDefault();
            closeDrawer();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [drawerOpen, closeDrawer]);
    // A page header showing the menu button (the project chat) replaces the top bar.
    const [navHosts, setNavHosts] = useState(0);
    const hostNav = useCallback(() => {
        setNavHosts(n => n + 1);
        return () => setNavHosts(n => n - 1);
    }, []);

    const remoteWorkspaces = useMemo(
        () => [...repos.filter(isRemoteRepo).map(r => r.workspace), ...remoteGroupWorkspaces],
        [repos, remoteGroupWorkspaces],
    );
    const remoteConnectionKey = useMemo(
        () => remoteWorkspaces.map(ws => `${(ws as any).remote?.serverId}:${(ws as any).remote?.connection}`).sort().join('|'),
        [remoteWorkspaces],
    );
    const [menuError, setMenuError] = useState<string | null>(null);
    // Pins and drags shown before the server confirms them; fresh project data replaces them.
    const [overrides, setOverrides] = useState<ProjectOverrides>(NO_PROJECT_OVERRIDES);
    useEffect(() => { setOverrides(NO_PROJECT_OVERRIDES); }, [state.workspaces, remoteWorkspaces]);
    const sections = useMemo(
        () => applyProjectOverrides(buildProjectSections(state.workspaces, remoteWorkspaces, remoteFailures), overrides),
        [state.workspaces, remoteWorkspaces, remoteFailures, overrides],
    );
    const { projectSections, repos: singleRepos, archived: archivedProjects } = useMemo(() => splitProjects(sections), [sections]);
    const choices = useMemo(() => projectSections.flatMap(s => s.projects).map(p => ({ selectionId: p.selectionId, name: p.name, remote: !!p.baseUrl, ...(p.serverLabel ? { serverLabel: p.serverLabel } : {}) })), [projectSections]);
    const allProjects = useMemo(() => sections.flatMap(s => s.projects), [sections]);
    // A chat in a sandbox opens as a thread of the project that started it; read the list at call time so a refresh never restarts the lookup.
    const allProjectsRef = useRef(allProjects);
    allProjectsRef.current = allProjects;
    const resolveProcessHref = useCallback(async (target: ProcessLinkTarget) =>
        target.workspaceId.startsWith('sandbox-')
            ? resolveSandboxInboxHref({ id: target.processId, workspaceId: target.workspaceId } as Parameters<typeof resolveSandboxInboxHref>[0], allProjectsRef.current)
            : target.href, []);
    // What the Artifacts and Scheduled pages read: this machine's global chats,
    // its projects and repos, and those on connected servers that answer.
    const pageSources = useMemo<ArtifactSource[]>(() => [GLOBAL_ARTIFACT_SOURCE, ...projectSources(allProjects)], [allProjects]);
    // Connected servers those pages name without trying: offline ones, and online ones whose project list failed.
    const unreachable = useMemo(() => unreachableServers(allProjects, sections.filter(s => s.remote && s.error?.unreachable).map(s => s.label)),
        [allProjects, sections]);
    const unreadable = useMemo(() => sections.filter(s => s.remote && s.error && !s.error.unreachable).map(s => s.label), [sections]);
    // Where "New schedule" can add one: local, not archived projects and repos (the ones the Scheduled page lists).
    const scheduleTargets = useMemo<ScheduleTarget[]>(() => allProjects.filter(p => !p.baseUrl && !p.archived)
        .map(p => ({ workspaceId: p.workspaceId, name: p.name, kind: p.kind })), [allProjects]);
    // Chat pins (and project pins on servers too old to keep them) stay in this browser.
    const [localPinned, setPinned] = useState<string[]>(() => readPinned());
    const { pinned, toMigrate } = useMemo(
        () => effectivePinned(localPinned, projectSections.flatMap(s => s.projects)),
        [localPinned, projectSections],
    );
    const refreshProjectsRef = useRef<() => void>(() => {});
    const pinOnServer = useCallback((project: ShellProject, next: boolean) => {
        setOverrides(prev => ({
            pinned: { ...prev.pinned, [project.selectionId]: next },
            // The server puts it on top of its new section.
            sortOrder: { ...prev.sortOrder, [project.selectionId]: -1 },
        }));
        setMenuError(null);
        setProjectPinned(project.workspaceId, next, project.baseUrl)
            .catch(err => setMenuError(getSpaCocClientErrorMessage(err, next ? tr('projects.couldNotPinTheProject') : tr('projects.couldNotUnpinTheProject'))))
            .finally(refreshProjectsRef.current);
    }, []);
    // Project pins this browser kept before servers did: move them to the server once.
    useEffect(() => {
        if (toMigrate.length === 0) {return;}
        const keys = new Set(toMigrate.map(p => pinKey({ kind: 'project', selectionId: p.selectionId })));
        setPinned(prev => { const next = prev.filter(k => !keys.has(k)); writePinned(next); return next; });
        for (const project of toMigrate) {pinOnServer(project, true);}
    }, [toMigrate, pinOnServer]);
    const togglePin = useCallback((key: string) => {
        const project = projectSections.flatMap(s => s.projects).find(p => pinKey({ kind: 'project', selectionId: p.selectionId }) === key);
        if (project && project.pinned !== undefined) {
            pinOnServer(project, !project.pinned);
            return;
        }
        setPinned(prev => { const next = togglePinned(prev, key); writePinned(next); return next; });
    }, [projectSections, pinOnServer]);
    /** A drag in the sidebar: save the list's new order on its server. */
    const onReorderProjects = useCallback((projects: ShellProject[], newOrder: string[]) => {
        const byId = new Map(projects.map(p => [p.selectionId, p]));
        const moved = newOrder.map(id => byId.get(id)).filter((p): p is ShellProject => !!p);
        const baseUrl = moved[0]?.baseUrl;
        if (moved.length === 0 || moved.some(p => p.baseUrl !== baseUrl)) {return;}
        const dragged = byId.get(movedId(projects.map(p => p.selectionId), newOrder) ?? '');
        if (!dragged) {return;}
        const sortOrders = reorderedSortOrders(moved, newOrder);
        setOverrides(prev => ({ pinned: prev.pinned, sortOrder: { ...prev.sortOrder, ...sortOrders } }));
        setMenuError(null);
        moveProject(dragged.workspaceId, sortOrders[dragged.selectionId] ?? 0, baseUrl)
            .catch(err => setMenuError(getSpaCocClientErrorMessage(err, tr('projects.couldNotSaveTheProjectOrder'))))
            .finally(refreshProjectsRef.current);
    }, []);
    // Chat pins this browser kept before servers did: move them to this server once.
    useEffect(() => {
        const chatIds = localPinned.filter(key => key.startsWith('chat:')).map(key => key.slice('chat:'.length));
        if (chatIds.length === 0) {return;}
        let live = true;
        void Promise.all(chatIds.map(id => setChatPinned(id, true).then(() => true, (err: { status?: number; message?: string }) =>
            // A chat that is gone has nothing to pin.
            /not found/i.test(err?.message ?? ''))))
            .then(moved => {
                const done = new Set(chatIds.filter((_, i) => moved[i]).map(id => pinKey({ kind: 'chat', taskId: id })));
                if (done.size === 0) {return;}
                setPinned(prev => { const next = prev.filter(k => !done.has(k)); writePinned(next); return next; });
                if (live) {notifyThreadPinsChanged();}
            });
        return () => { live = false; };
    }, [localPinned]);
    // Each project's chat-feed status (running, queued, waiting on you, latest
    // activity, repos). Sidebar rows say "Running" from it; Projects cards show it.
    const [feedStatuses, setFeedStatuses] = useState<ReadonlyMap<string, ProjectStatus>>(() => new Map());
    const reportStatus = useCallback((selectionId: string, status: ProjectStatus | undefined) => {
        setFeedStatuses(prev => {
            if (!status && !prev.has(selectionId)) {return prev;}
            const next = new Map(prev);
            if (status) {next.set(selectionId, status);} else {next.delete(selectionId);}
            return next;
        });
    }, []);
    const activityProjects = useMemo(() => projectSections.flatMap(s => s.projects).filter(p => p.kind === 'group'), [projectSections]);

    // The project ⋯ menu: Rename saves inline; Settings / Icon and color and Delete open dialogs.
    const [settingsFor, setSettingsFor] = useState<{ project: ShellProject; appearanceOnly: boolean; focus?: 'instructions' } | null>(null);
    const [deleteFor, setDeleteFor] = useState<ShellProject | null>(null);
    const refreshProjects = useCallback(() => { void fetchRepos(); }, [fetchRepos]);
    refreshProjectsRef.current = refreshProjects;
    const archive = useCallback(async (project: ShellProject, archived: boolean) => {
        await setProjectArchived(project.workspaceId, archived, project.baseUrl);
        refreshProjects();
    }, [refreshProjects]);
    const onProjectAction = useCallback((action: Exclude<ProjectMenuAction, 'pin' | 'rename'>, project: ShellProject) => {
        setMenuError(null);
        if (action === 'open-window') {openProjectInNewWindow(project.selectionId);}
        else if (action === 'settings' || action === 'appearance') {setSettingsFor({ project, appearanceOnly: action === 'appearance' });}
        else if (action === 'delete') {setDeleteFor(project);}
        else {
            archive(project, action === 'archive').catch(err =>
                setMenuError(getSpaCocClientErrorMessage(err, action === 'archive' ? tr('projects.couldNotArchiveTheProject') : tr('projects.couldNotUnarchiveTheProject'))));
        }
    }, [archive]);
    const onRenameProject = useCallback(async (project: ShellProject, name: string) => {
        await renameProject(project.workspaceId, name, project.baseUrl);
        refreshProjects();
    }, [refreshProjects]);

    const routeSelection = route.kind === 'project' || route.kind === 'chat' || route.kind === 'new-chat' || route.kind === 'remote-chat' ? route.selectionId : null;
    // Home is a new global chat, like the Claude app's New.
    const global = route.kind === 'home' || isGlobalSelection(routeSelection);
    const project = global ? null : findProject(sections, routeSelection);
    // Bare workspace ids (`group-coc`) can exist on a remote server too: tell the
    // clone registry which project is open so its reads go to that project's
    // server. A layout effect, so it is set before children's fetch effects run.
    const routedSelection = global ? null : routeSelection;
    useLayoutEffect(() => { setProjectRouteForRouting(routedSelection); }, [routedSelection]);
    useLayoutEffect(() => () => { setProjectRouteForRouting(null); }, []);
    // "Manage" on an inline "Updated project instructions" row: that chat's project, on its instructions.
    const openProjectInstructions = useCallback((workspaceId: string) => {
        const target = project?.workspaceId === workspaceId ? project : allProjects.find(p => p.workspaceId === workspaceId);
        if (target) {setSettingsFor({ project: target, appearanceOnly: false, focus: 'instructions' });}
    }, [project, allProjects]);
    useProjectPageLinks(dispatch, { selectionId: routeSelection, ready: !!project, nameFor: id => allProjects.find(p => p.selectionId === id)?.name });
    const scope: ChatScope | null = global ? { kind: 'global' } : project ? { kind: 'project', project } : null;

    const recentsState = useProjectChats(GLOBAL_WORKSPACE_ID, GLOBAL_WORKSPACE_ID);
    const projectState = useProjectChats(project?.selectionId ?? null, project?.workspaceId ?? null);
    const chatsState = global ? recentsState : projectState;
    const { chats, truncated: chatsTruncated } = chatsState;
    const chatsLoad = useMemo(() => ({
        loaded: chatsState.loaded, error: chatsState.error, retry: chatsState.refresh,
        total: chatsState.total, hasMore: chatsState.truncated, loadOlder: chatsState.loadOlder,
        loadingOlder: chatsState.loadingOlder, olderError: chatsState.olderError,
    }), [chatsState.loaded, chatsState.error, chatsState.refresh, chatsState.total, chatsState.truncated, chatsState.loadOlder, chatsState.loadingOlder, chatsState.olderError]);
    // Chats someone resolved leave Recents; they stay in Search and their lists.
    const recents = useMemo(() => recentsState.chats.filter(chat => !isMarkedResolved(chat.summary)), [recentsState.chats]);
    // Local projects' sandbox threads join the Inbox, wherever they run; opening the Inbox reads again at once.
    const [inboxRead, setInboxRead] = useState<InboxReadState | undefined>(undefined);
    const inbox = useInbox(allProjects, route.kind === 'inbox', setInboxRead);
    const projectStatuses = useMemo(() => mergeProjectStatuses(feedStatuses, inbox, inboxRead?.activity), [feedStatuses, inbox, inboxRead?.activity]);
    // Pinned threads (sidebar Pinned): chats pinned here, and pinned sandbox threads from the Inbox's listings.
    const pinnedThreads = usePinnedThreads(allProjects, inboxRead?.sandboxes, inboxRead?.retry);
    const unpinThread = useCallback((thread: PinnedThread) => {
        setMenuError(null);
        pinnedThreads.unpin(thread).catch(err => setMenuError(getSpaCocClientErrorMessage(err, tr('projects.couldNotUnpinTheThread'))));
    }, [pinnedThreads.unpin]);
    const pinChat = useCallback((chatId: string) => {
        setMenuError(null);
        setChatPinned(chatId, true).then(notifyThreadPinsChanged, err => setMenuError(getSpaCocClientErrorMessage(err, tr('projects.couldNotPinTheChat'))));
    }, []);
    // Projects with chats running or queued, on a server that answers.
    const running = useMemo(() => new Set(allProjects.filter(p => {
        const status = feedStatuses.get(p.selectionId);
        return !p.offline && !!status && status.working + status.needsYou + status.queued > 0;
    }).map(p => p.selectionId)), [allProjects, feedStatuses]);
    const inboxCount = inboxAttentionCount(inbox);
    const messagesUnread = useMessagesUnread();
    const navMenu = useMemo<ProjectsNavMenu | null>(() => (isMobile ? {
        open: drawerOpen,
        inboxCount,
        onOpen: button => { drawerOpenerRef.current = button; setDrawerOpen(true); },
        host: hostNav,
    } : null), [isMobile, drawerOpen, inboxCount, hostNav]);

    let main: JSX.Element;
    if (route.kind === 'invalid') {
        main = <div role="alert" className="p-4 text-sm text-[#d32f2f]">{tr('layout.invalidLink')}</div>;
    } else if (route.kind === 'inbox') {
        main = <InboxView items={inbox} projects={allProjects} read={inboxRead} unreachable={unreachable} unreadable={unreadable} />;
    } else if (route.kind === 'plugins') {
        main = <PluginsPage />;
    } else if (route.kind === 'messages') {
        main = <MessagesView chatId={route.chatId} isMobile={isMobile} />;
    } else if (route.kind === 'artifacts') {
        main = <ArtifactsView sources={pageSources} unreachable={unreachable} unreadable={unreadable} open={route.open ?? null} />;
    } else if (route.kind === 'search') {
        main = <SearchView />;
    } else if (route.kind === 'scheduled') {
        main = <ScheduledView sources={pageSources} unreachable={unreachable} unreadable={unreadable} targets={scheduleTargets} open={route.open} />;
    } else if (route.kind === 'projects') {
        main = <ProjectsListView projectSections={projectSections} statuses={projectStatuses} statusesReady={inboxReadSettled(inboxRead, allProjects, reposLoading)} loading={reposLoading} loadError={reposLoadError} onNewProject={() => setNewProjectOpen(true)} onImportProject={setImportFile} onRetry={retryProjectServer} />;
    } else if (route.kind === 'process-link') {
        main = <ProcessLinkRoute key={route.hash} hash={route.hash} resolveHref={resolveProcessHref} />;
    } else if (route.kind === 'chat-reference') {
        // A chat link from another chat: find the chat, then open it like the classic look does.
        main = <DashboardChatReferenceRoute key={route.hash} hash={route.hash} />;
    } else if (!scope && reposLoading) {
        // Opened straight from a link: the project list is still loading, so it is not "missing" yet.
        main = <div className="flex h-full items-center justify-center text-[13px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-loading">{tr('common.loading')}</div>;
    } else if (!scope) {
        main = (
            <div className="flex h-full flex-col items-center justify-center gap-3 text-[13px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-empty">
                <div>{tr('projects.thisProjectIsNotAvailable')}</div>
                <a href={NEW_GLOBAL_CHAT_HASH} className="rounded-lg bg-[#5b4bdb] px-3 py-1.5 font-semibold text-white no-underline">{tr('projects.startANewChat')}</a>
            </div>
        );
    } else {
        const projectKey = project ? pinKey({ kind: 'project', selectionId: project.selectionId }) : null;
        main = <ProjectView scope={scope} chats={chats} chatsTruncated={chatsTruncated} chatsLoad={chatsLoad} taskId={route.kind === 'chat' ? route.taskId : null} choices={choices}
            remoteChatId={route.kind === 'remote-chat' ? route.linkId : null}
            remoteChatProcessId={route.kind === 'remote-chat' ? route.processId ?? null : null}
            status={project ? projectStatuses.get(project.selectionId) : undefined}
            projectMenu={project && projectKey ? {
                pinned: pinned.includes(projectKey),
                // The header has no inline rename field: Rename opens Settings, which edits the name.
                onAction: action => action === 'pin' ? togglePin(projectKey)
                    : onProjectAction(action === 'rename' ? 'settings' : action, project),
            } : undefined} />;
    }

    const sidebar = (
        <ProjectSidebar
            projectSections={projectSections}
            projectsState={listState}
            onRetryProjects={retryProjectServer}
            repos={singleRepos}
            recents={recents}
            route={route}
            activeSelectionId={project?.selectionId ?? null}
            inboxCount={inboxCount}
            messagesUnread={messagesUnread}
            pinned={pinned}
            pinnedThreads={pinnedThreads.threads}
            runningProjects={running}
            onTogglePin={togglePin}
            onPinChat={pinChat}
            onUnpinThread={unpinThread}
            onReorderProjects={onReorderProjects}
            onNewProject={() => setNewProjectOpen(true)}
            archived={archivedProjects}
            onProjectAction={onProjectAction}
            onRenameProject={onRenameProject}
            footer={<AccountMenu onOpenSettings={onAdminOpen} />}
            className={isMobile ? 'w-[min(320px,85vw)] shadow-xl' : undefined}
            macTitleBar={macTitleBar}
            titleBarNav={isMobile ? undefined : <TitleBarNav collapsed={false} onToggleSidebar={toggleSidebar} />}
        />
    );
    const sidebarHidden = !isMobile && sidebarCollapsed;
    const mobileTitle = route.kind === 'inbox' ? tr('projects.inbox') : route.kind === 'plugins' ? tr('projects.pluginsSkills') : route.kind === 'projects' ? tr('projects.projects') : route.kind === 'artifacts' ? tr('projects.artifacts') : route.kind === 'scheduled' ? tr('projects.scheduled') : route.kind === 'search' ? tr('common.search') : route.kind === 'messages' ? tr('projects.messages') : project?.name ?? 'CoC';

    return (
        <ProjectListStatusContext.Provider value={listStatus}>
        <ProjectsNavMenuContext.Provider value={navMenu}>
        <div className={cn('flex h-full min-h-0 bg-white text-[#1e1e1e] dark:bg-[#1e1e1e] dark:text-[#cccccc]', macTitleBar && !isMobile && 'mac-titlebar-shell relative isolate')}
            data-testid="projects-shell">
            {activityProjects.map(p => <ProjectActivityFeed key={p.selectionId} project={p} onChange={reportStatus} />)}
            <RemoteConnectionPoller onStatusChanged={() => { void fetchRepos(); }} refreshKey={remoteConnectionKey} />
            {macTitleBar && !isMobile && (
                // The window's drag area: the top row of the window, behind the headers that start there (chat
                // header, Threads | Context tabs). Painted beneath them (-z) so clicks still reach their controls,
                // and first in the DOM so the no-drag rule on those controls (tailwind.css, .mac-titlebar-shell) cuts
                // them out of it.
                <div className="drag-region absolute inset-x-0 top-0 -z-10 h-10"
                    data-testid="projects-mac-titlebar" aria-hidden="true" />
            )}
            {!isMobile && !sidebarCollapsed && sidebar}
            {isMobile && drawerOpen && (
                <div className="fixed inset-0 z-[1000] flex" data-testid="projects-sidebar-drawer">
                    {sidebar}
                    <button type="button" aria-label={tr('projects.closeProjectsMenu')} data-testid="projects-sidebar-backdrop"
                        onClick={closeDrawer} className="min-w-0 flex-1 bg-black/30" />
                </div>
            )}
            <main className="flex min-w-0 flex-1 flex-col">
                {navMenu && navHosts === 0 && (
                    <div className="drag-region flex h-11 flex-none items-center gap-1 border-b border-[#e0e0e0] px-1 dark:border-[#2b2b2b]" data-testid="projects-mobile-bar"
                        style={macTitleBar ? { paddingLeft: '80px' } : undefined}>
                        <NavMenuButton menu={navMenu} />
                        <span className="min-w-0 flex-1 truncate text-[14px] font-semibold">{mobileTitle}</span>
                        <a href={project ? newChatHash(project.selectionId) : NEW_GLOBAL_CHAT_HASH} onClick={requestNewChatFocus} data-testid="projects-mobile-new-thread"
                            className="flex h-9 flex-none items-center rounded-lg px-3 text-[13px] font-semibold text-[#5b4bdb] no-underline hover:bg-[#e8e8e8] dark:text-[#8577f5] dark:hover:bg-[#2a2d2e]">
                            {tr('projects.newChat')}
                        </a>
                    </div>
                )}
                {sidebarHidden && (
                    // Sidebar hidden: its title bar controls move to a slim top row
                    // here (clear of the traffic lights on macOS; the window drag area).
                    <div className={cn('drag-region flex h-10 flex-none items-center border-b border-[#e0e0e0] pr-2 dark:border-[#2b2b2b]', macTitleBar ? 'pl-[84px]' : 'pl-2')}
                        data-testid="projects-collapsed-bar">
                        <TitleBarNav collapsed onToggleSidebar={toggleSidebar} />
                    </div>
                )}
                {menuError && <div role="alert" className="border-b border-[#fecaca] bg-[#fef2f2] px-4 py-2 text-[12px] text-[#b91c1c]" data-testid="projects-menu-error">{menuError}</div>}
                <div className="min-h-0 flex-1">
                    <ProjectInstructionsOpenerProvider value={openProjectInstructions}>{main}</ProjectInstructionsOpenerProvider>
                </div>
            </main>
            <ProjectAppearanceDialog
                project={settingsFor?.appearanceOnly ? settingsFor.project : null}
                onClose={() => setSettingsFor(null)}
                onSave={async (target, values) => {
                    await saveProjectAppearance(target.workspaceId, { icon: values.icon, color: values.color }, target.baseUrl);
                    setSettingsFor(null);
                    refreshProjects();
                }}
            />
            <ProjectSettingsDialog
                project={settingsFor && !settingsFor.appearanceOnly ? settingsFor.project : null}
                focus={settingsFor?.focus}
                onClose={() => setSettingsFor(null)}
                onArchive={target => {
                    archive(target, true).catch(err => setMenuError(getSpaCocClientErrorMessage(err, tr('projects.couldNotArchiveTheProject'))));
                }}
                onDelete={target => setDeleteFor(target)}
                onAppearanceSaved={refreshProjects}
                renderEnvironment={target => <ContextTab scope={{ kind: 'project', project: target }} taskId={null} choices={[]}
                    onOpenFileInPanel={() => { setSettingsFor(null); window.location.hash = projectHash(target.selectionId); }} />}
            />
            <DeleteProjectDialog
                project={deleteFor}
                onClose={() => setDeleteFor(null)}
                onArchive={async target => { await archive(target, true); setDeleteFor(null); }}
                onDelete={async target => {
                    await deleteProject(target.workspaceId, target.baseUrl);
                    setDeleteFor(null);
                    const key = pinKey({ kind: 'project', selectionId: target.selectionId });
                    setPinned(prev => { if (!prev.includes(key)) {return prev;} const next = prev.filter(k => k !== key); writePinned(next); return next; });
                    if (routeSelection === target.selectionId) {window.location.hash = NEW_GLOBAL_CHAT_HASH;}
                    refreshProjects();
                }}
            />
            <NewProjectDialog
                open={newProjectOpen}
                onClose={() => setNewProjectOpen(false)}
                onCreated={selectionId => {
                    setNewProjectOpen(false);
                    window.location.hash = projectHash(selectionId);
                }}
            />
            {importFile && (
                <ProjectImportDialog
                    file={importFile}
                    onClose={() => setImportFile(null)}
                    onImported={async created => {
                        dispatch({ type: 'WORKSPACE_REGISTERED', workspace: await projectWorkspace(created) });
                        setImportFile(null);
                        window.location.hash = projectHash(created.id);
                    }}
                />
            )}
        </div>
        </ProjectsNavMenuContext.Provider>
        </ProjectListStatusContext.Provider>
    );
}
