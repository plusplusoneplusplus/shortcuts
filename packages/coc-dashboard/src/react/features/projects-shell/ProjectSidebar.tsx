/**
 * ProjectSidebar — the Projects shell's left column, laid out like the Claude
 * app: New, Search, Projects and Inbox at the top, then the projects (repo
 * groups) per server, then Recents (global chats, which belong to no project),
 * and a collapsed Repos section that keeps single repos and their chats
 * reachable.
 */

import { useState } from 'react';
import { cn } from '../../ui';
import { ThreadStateDot } from './ThreadStateDot';
import {
    GLOBAL_WORKSPACE_ID,
    INBOX_HASH,
    NEW_GLOBAL_CHAT_HASH,
    PROJECTS_HASH,
    chatHash,
    projectHash,
    type ProjectSection,
    type ShellChat,
    type ShellProject,
    type ShellRoute,
} from './projectsModel';

export const REPOS_OPEN_KEY = 'coc-projects-shell-repos-open';

export interface ProjectSidebarProps {
    /** Projects (repo groups) per server: Local first. */
    projectSections: ProjectSection[];
    /** Single repos, for the collapsed Repos section. */
    repos: ShellProject[];
    /** Global chats (no project), newest first. */
    recents: ShellChat[];
    route: ShellRoute;
    /** Selection id of the project or repo the main pane shows, if any. */
    activeSelectionId: string | null;
    inboxCount: number;
    onNewProject: () => void;
    /** Opens the Ctrl/Cmd+K switcher; omitted when that flag is off. */
    onOpenSearch?: () => void;
    onOpenSettings: () => void;
    onClassicLook: () => void;
    /** Overrides the column width (the phone drawer passes its own). */
    className?: string;
}

const ROW = 'flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 [@media(pointer:coarse)]:py-2 text-left text-[13px] text-[#1e1e1e] no-underline dark:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2a2d2e]';
const ACTIVE = 'bg-[#e4e4e4] dark:bg-[#37373d] font-semibold';
const HEADING = 'flex w-full items-center gap-1 px-2 pb-1 pt-3 text-[11.5px] font-medium text-[#616161] dark:text-[#a0a0a0]';

function Icon({ name }: { name: 'new' | 'search' | 'projects' | 'inbox' | 'group' | 'repo' }) {
    const paths: Record<typeof name, JSX.Element> = {
        new: <path d="M8 3v10M3 8h10" />,
        search: <><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5 14 14" /></>,
        projects: <><rect x="2" y="3" width="12" height="3" rx="1" /><rect x="2.5" y="6" width="11" height="7" rx="1" /></>,
        inbox: <><path d="M2 9.5 3.8 3.5h8.4L14 9.5V13H2z" /><path d="M2 9.5h3.5l1 1.5h3l1-1.5H14" /></>,
        group: <><rect x="1.5" y="3" width="13" height="10" rx="1.5" /><path d="M1.5 6h13" /></>,
        repo: <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3H6l1.5 1.5h5A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5z" />,
    };
    return (
        <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" className="flex-none text-[#616161] dark:text-[#a0a0a0]" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round">
            {paths[name]}
        </svg>
    );
}

function Chevron({ open }: { open: boolean }) {
    return (
        <svg aria-hidden="true" width="10" height="10" viewBox="0 0 10 10" className={cn('flex-none transition-transform', open ? 'rotate-0' : '-rotate-90')} fill="none" stroke="currentColor" strokeWidth="1.4">
            <path d="M2 3.5 5 6.5 8 3.5" />
        </svg>
    );
}

function readReposOpen(): boolean {
    try { return window.localStorage.getItem(REPOS_OPEN_KEY) === '1'; } catch { return false; }
}

export function ProjectSidebar({
    projectSections, repos, recents, route, activeSelectionId, inboxCount,
    onNewProject, onOpenSearch, onOpenSettings, onClassicLook, className,
}: ProjectSidebarProps) {
    const [reposOpen, setReposOpen] = useState(readReposOpen);
    const [recentsOpen, setRecentsOpen] = useState(true);
    const taskId = route.kind === 'chat' ? route.taskId : null;
    const newGlobal = route.kind === 'new-chat' && route.selectionId === GLOBAL_WORKSPACE_ID;
    const showServerLabels = projectSections.length > 1;
    const projectCount = projectSections.reduce((n, s) => n + s.projects.length, 0);

    const toggleRepos = () => {
        setReposOpen(open => {
            try { window.localStorage.setItem(REPOS_OPEN_KEY, open ? '0' : '1'); } catch { /* private mode */ }
            return !open;
        });
    };

    return (
        <nav aria-label="CoC" data-testid="projects-sidebar"
            className={cn('flex h-full flex-none flex-col border-r border-[#e0e0e0] bg-[#f7f7f7] dark:border-[#2b2b2b] dark:bg-[#181818]', className ?? 'w-[264px]')}>
            <div className="px-4 pb-1 pt-3 text-[15px] font-bold text-[#1e1e1e] dark:text-[#e0e0e0]">CoC</div>
            <div className="flex flex-col gap-0.5 px-2 pt-1">
                <a href={NEW_GLOBAL_CHAT_HASH} data-testid="projects-new-chat" className={cn(ROW, newGlobal && ACTIVE)}>
                    <Icon name="new" /><span>New chat</span>
                </a>
                {onOpenSearch && (
                    <button type="button" onClick={onOpenSearch} data-testid="projects-search" className={ROW}>
                        <Icon name="search" /><span className="flex-1">Search</span>
                        <kbd className="text-[11px] font-normal text-[#8a8a8a]">Ctrl K</kbd>
                    </button>
                )}
                <a href={PROJECTS_HASH} data-testid="projects-all" className={cn(ROW, route.kind === 'projects' && ACTIVE)}>
                    <Icon name="projects" /><span>Projects</span>
                </a>
                <a href={INBOX_HASH} data-testid="projects-inbox" className={cn(ROW, route.kind === 'inbox' && ACTIVE)}>
                    <Icon name="inbox" /><span className="flex-1">Inbox</span>
                    {inboxCount > 0 && <span className="rounded-full bg-[#c2410c] px-1.5 text-[11px] font-semibold text-white">{inboxCount}</span>}
                </a>
            </div>

            <div className="mt-1 min-h-0 flex-1 overflow-y-auto px-2 pb-2">
                <div className={HEADING}>
                    <span className="flex-1">Projects</span>
                    <button type="button" onClick={onNewProject} data-testid="projects-new-project" aria-label="New project"
                        className="rounded px-1.5 text-[15px] leading-none text-[#616161] hover:bg-[#e0e0e0] dark:text-[#a0a0a0] dark:hover:bg-[#37373d]">
                        +
                    </button>
                </div>
                {projectCount === 0 && (
                    <button type="button" onClick={onNewProject} className="px-2 py-1 text-left text-[12px] text-[#0078d4] hover:underline dark:text-[#3794ff]">
                        Create your first project
                    </button>
                )}
                {projectSections.map(section => (
                    section.projects.length === 0 ? null : (
                        <div key={section.label} data-testid="projects-section" data-remote={section.remote ? 'true' : undefined}>
                            {showServerLabels && (
                                <div className="px-2 pb-0.5 pt-1.5 text-[11px] text-[#8a8a8a]">
                                    {section.remote ? `${section.label} (remote)` : section.label}
                                </div>
                            )}
                            {section.projects.map(project => (
                                <a key={project.selectionId} href={projectHash(project.selectionId)}
                                    data-testid="projects-project-row" data-project-id={project.selectionId}
                                    className={cn(ROW, activeSelectionId === project.selectionId && ACTIVE, project.offline && 'opacity-60')}>
                                    <Icon name="group" />
                                    <span className="truncate">{project.name}</span>
                                    {project.offline && <span className="ml-auto text-[11px] text-[#616161]">offline</span>}
                                </a>
                            ))}
                        </div>
                    )
                ))}

                <button type="button" className={HEADING} onClick={() => setRecentsOpen(o => !o)} aria-expanded={recentsOpen} data-testid="projects-recents-toggle">
                    <span>Recents</span><Chevron open={recentsOpen} />
                </button>
                {recentsOpen && (
                    <div data-testid="projects-recents">
                        {recents.length === 0 && <div className="px-2 py-1 text-[12px] text-[#8a8a8a]">No chats yet.</div>}
                        {recents.slice(0, 40).map(chat => (
                            <a key={chat.summary.id} href={chatHash(GLOBAL_WORKSPACE_ID, chat.summary.id)} data-testid="projects-recent-row"
                                className={cn(ROW, 'py-1', taskId === chat.summary.id && ACTIVE)}>
                                <span className="min-w-0 flex-1 truncate">{chat.title}</span>
                                {chat.state !== 'done' && <ThreadStateDot state={chat.state} />}
                            </a>
                        ))}
                    </div>
                )}

                {repos.length > 0 && (
                    <>
                        <button type="button" className={HEADING} onClick={toggleRepos} aria-expanded={reposOpen} data-testid="projects-repos-toggle">
                            <span>Repos</span><Chevron open={reposOpen} />
                            <span className="ml-auto text-[11px] font-normal">{repos.length}</span>
                        </button>
                        {reposOpen && (
                            <div data-testid="projects-repos">
                                {repos.map(repo => (
                                    <a key={repo.selectionId} href={projectHash(repo.selectionId)} data-testid="projects-repo-row"
                                        className={cn(ROW, 'py-1', activeSelectionId === repo.selectionId && ACTIVE, repo.offline && 'opacity-60')}>
                                        <Icon name="repo" />
                                        <span className="truncate">{repo.name}</span>
                                        {repo.serverLabel && <span className="ml-auto truncate text-[11px] text-[#8a8a8a]">{repo.serverLabel}</span>}
                                    </a>
                                ))}
                            </div>
                        )}
                    </>
                )}
            </div>
            <div className="flex items-center justify-between gap-2 border-t border-[#e0e0e0] px-3 py-2 dark:border-[#2b2b2b]">
                <button type="button" onClick={onOpenSettings} data-testid="projects-settings"
                    className="text-[12px] text-[#616161] hover:text-[#1e1e1e] dark:text-[#a0a0a0] dark:hover:text-white">Settings</button>
                <button type="button" onClick={onClassicLook} data-testid="projects-classic-look"
                    className="text-[12px] text-[#0078d4] hover:underline dark:text-[#3794ff]">Back to classic look</button>
            </div>
        </nav>
    );
}
