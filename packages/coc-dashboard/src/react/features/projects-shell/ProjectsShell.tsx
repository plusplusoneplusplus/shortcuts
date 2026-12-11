/**
 * ProjectsShell — the "New look: Projects" dashboard shell (`features.projectsShell`).
 *
 * Replaces the classic top bar and router with a projects sidebar and one main
 * pane. A project is a registered repo or folder, a multi-repo project (a repo
 * group), or an empty project; each lists its threads, every thread being a
 * Copilot or Claude session. Routes reuse the classic `#repos/...` hashes, so
 * deep links and the composer's post-send navigation work in both looks.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useApp } from '../../contexts/AppContext';
import { useRepos } from '../../contexts/ReposContext';
import { isRemoteRepo } from '../../repos/repoGrouping';
import { getSpaCocClient, getSpaCocClientErrorMessage } from '../../api/cocClient';
import { applyRuntimeConfigPatch } from '../../utils/config';
import { useQuickSwitcherEnabled } from '../../hooks/feature-flags/useQuickSwitcherEnabled';
import { useBreakpoint } from '../../hooks/ui/useBreakpoint';
import { ProjectSidebar } from './ProjectSidebar';
import { ProjectHome } from './ProjectHome';
import { NewProjectDialog } from './ProjectDialogs';
import { NewThreadView, ThreadView } from './ThreadView';
import { InboxView, useInbox } from './InboxView';
import { useProjectChats } from './useProjectChats';
import {
    buildProjectSections,
    findProject,
    newChatHash,
    parseShellRoute,
    projectHash,
    type ShellRoute,
} from './projectsModel';

export const LAST_PROJECT_KEY = 'coc-projects-shell-last-project';

function useShellRoute(): ShellRoute {
    const [hash, setHash] = useState(() => window.location.hash);
    useEffect(() => {
        const onChange = () => setHash(window.location.hash);
        window.addEventListener('hashchange', onChange);
        return () => window.removeEventListener('hashchange', onChange);
    }, []);
    return useMemo(() => parseShellRoute(hash), [hash]);
}

function readLastProject(): string | null {
    try { return window.localStorage.getItem(LAST_PROJECT_KEY); } catch { return null; }
}

/** Turn the new look off for this server and switch the page back at once. */
export async function switchToClassicLook(): Promise<void> {
    await getSpaCocClient().admin.updateConfig({ 'features.projectsShell': false } as never);
    applyRuntimeConfigPatch({ projectsShellEnabled: false });
}

export function ProjectsShell({ onAdminOpen }: { onAdminOpen: () => void }) {
    const { state } = useApp();
    const { repos, remoteGroupWorkspaces } = useRepos();
    const route = useShellRoute();
    const quickSwitcher = useQuickSwitcherEnabled();
    const [newProjectOpen, setNewProjectOpen] = useState(false);
    const [switchError, setSwitchError] = useState<string | null>(null);
    const { isMobile } = useBreakpoint();
    const [drawerOpen, setDrawerOpen] = useState(false);

    // On phones the sidebar is a drawer; any navigation closes it.
    useEffect(() => { setDrawerOpen(false); }, [route]);
    useEffect(() => { if (!isMobile) setDrawerOpen(false); }, [isMobile]);

    const remoteWorkspaces = useMemo(
        () => [...repos.filter(isRemoteRepo).map(r => r.workspace), ...remoteGroupWorkspaces],
        [repos, remoteGroupWorkspaces],
    );
    const sections = useMemo(() => buildProjectSections(state.workspaces, remoteWorkspaces), [state.workspaces, remoteWorkspaces]);
    const allProjects = useMemo(() => sections.flatMap(s => s.projects), [sections]);

    const routeSelection = route.kind === 'project' || route.kind === 'chat' || route.kind === 'new-chat' ? route.selectionId : null;
    const project = findProject(sections, routeSelection)
        ?? (route.kind === 'home' ? findProject(sections, readLastProject()) ?? allProjects[0] ?? null : null);

    useEffect(() => {
        if (!project) return;
        try { window.localStorage.setItem(LAST_PROJECT_KEY, project.selectionId); } catch { /* private mode */ }
    }, [project]);

    const { chats } = useProjectChats(project?.selectionId ?? null, project?.workspaceId ?? null);
    const inbox = useInbox();
    const inboxCount = inbox.filter(item => item.state === 'needs-you' || item.state === 'failed').length;

    const openSearch = useCallback(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
    }, []);

    const classicLook = useCallback(async () => {
        setSwitchError(null);
        try {
            await switchToClassicLook();
        } catch (err) {
            setSwitchError(getSpaCocClientErrorMessage(err, 'Could not switch back. Turn off "New look: Projects" in Settings.'));
        }
    }, []);

    let main: JSX.Element;
    if (route.kind === 'inbox') {
        main = <InboxView items={inbox} projects={allProjects} />;
    } else if (!project) {
        main = (
            <div className="flex h-full flex-col items-center justify-center gap-3 text-[13px] text-[#616161]" data-testid="projects-empty">
                <div>{routeSelection ? 'This project is not available.' : 'No projects yet.'}</div>
                <button type="button" onClick={() => setNewProjectOpen(true)} className="rounded-lg bg-[#0078d4] px-3 py-1.5 font-semibold text-white">Create a project</button>
            </div>
        );
    } else if (route.kind === 'chat') {
        main = <ThreadView project={project} chats={chats} taskId={route.taskId} />;
    } else if (route.kind === 'new-chat') {
        main = <NewThreadView project={project} />;
    } else {
        main = <ProjectHome project={project} chats={chats} />;
    }

    const sidebar = (
        <ProjectSidebar
            sections={sections}
            route={route}
            activeProject={route.kind === 'inbox' ? null : project}
            chats={chats}
            inboxCount={inboxCount}
            onNewProject={() => setNewProjectOpen(true)}
            onOpenSearch={quickSwitcher ? openSearch : undefined}
            onOpenSettings={onAdminOpen}
            onClassicLook={classicLook}
            className={isMobile ? 'w-[min(320px,85vw)] shadow-xl' : undefined}
        />
    );
    const mobileTitle = route.kind === 'inbox' ? 'Inbox' : project?.name ?? 'CoC';

    return (
        <div className="flex h-full min-h-0 bg-white text-[#1e1e1e] dark:bg-[#1e1e1e] dark:text-[#cccccc]" data-testid="projects-shell">
            {!isMobile && sidebar}
            {isMobile && drawerOpen && (
                <div className="fixed inset-0 z-[1000] flex" data-testid="projects-sidebar-drawer">
                    {sidebar}
                    <button type="button" aria-label="Close projects menu" data-testid="projects-sidebar-backdrop"
                        onClick={() => setDrawerOpen(false)} className="min-w-0 flex-1 bg-black/30" />
                </div>
            )}
            <main className="flex min-w-0 flex-1 flex-col">
                {isMobile && (
                    <div className="flex h-11 flex-none items-center gap-1 border-b border-[#e0e0e0] px-1 dark:border-[#2b2b2b]" data-testid="projects-mobile-bar">
                        <button type="button" aria-label="Open projects menu" aria-expanded={drawerOpen} data-testid="projects-menu-btn"
                            onClick={() => setDrawerOpen(true)}
                            className="flex h-10 w-10 flex-none items-center justify-center rounded-md text-[18px] hover:bg-[#e8e8e8] dark:hover:bg-[#2a2d2e]">
                            <span aria-hidden="true">☰</span>
                            {inboxCount > 0 && <span className="sr-only">{inboxCount} in inbox</span>}
                        </button>
                        <span className="min-w-0 flex-1 truncate text-[14px] font-semibold">{mobileTitle}</span>
                        {project && route.kind !== 'inbox' && (
                            <a href={newChatHash(project.selectionId)} data-testid="projects-mobile-new-thread"
                                className="flex h-9 flex-none items-center rounded-lg px-3 text-[13px] font-semibold text-[#0078d4] no-underline hover:bg-[#e8e8e8] dark:text-[#3794ff] dark:hover:bg-[#2a2d2e]">
                                + New
                            </a>
                        )}
                    </div>
                )}
                {switchError && <div role="alert" className="border-b border-[#fecaca] bg-[#fef2f2] px-4 py-2 text-[12px] text-[#b91c1c]">{switchError}</div>}
                <div className="min-h-0 flex-1">{main}</div>
            </main>
            <NewProjectDialog
                open={newProjectOpen}
                onClose={() => setNewProjectOpen(false)}
                onCreated={selectionId => {
                    setNewProjectOpen(false);
                    window.location.hash = projectHash(selectionId);
                }}
            />
        </div>
    );
}
