/**
 * ProjectSidebar — the Projects shell's left column: Inbox, then projects
 * grouped Local and per remote server. The open project lists its threads
 * (each one a Copilot or Claude session in that project), and a thread that
 * started other threads lists them indented under it.
 */

import { cn } from '../../ui';
import { ThreadStateDot } from './ThreadStateDot';
import {
    INBOX_HASH,
    chatHash,
    newChatHash,
    projectHash,
    type ProjectSection,
    type ShellChat,
    type ShellProject,
    type ShellRoute,
} from './projectsModel';

export interface ProjectSidebarProps {
    sections: ProjectSection[];
    route: ShellRoute;
    activeProject: ShellProject | null;
    chats: ShellChat[];
    inboxCount: number;
    onNewProject: () => void;
    /** Opens the Ctrl/Cmd+K switcher; omitted when that flag is off. */
    onOpenSearch?: () => void;
    onOpenSettings: () => void;
    onClassicLook: () => void;
    /** Overrides the column width (the phone drawer passes its own). */
    className?: string;
}

const ROW = 'flex w-full items-center gap-2 rounded-md px-2 py-1 [@media(pointer:coarse)]:py-2 text-left text-[13px] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2a2d2e]';
const ACTIVE = 'bg-[#e0e0e0] dark:bg-[#37373d] font-semibold';

function activeTaskId(route: ShellRoute): string | null {
    return route.kind === 'chat' ? route.taskId : null;
}

function ProjectGlyph({ kind }: { kind: ShellProject['kind'] }) {
    return (
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" className="flex-none text-[#616161] dark:text-[#a0a0a0]" fill="none" stroke="currentColor" strokeWidth="1.3">
            {kind === 'group'
                ? <><rect x="1.5" y="3" width="13" height="10" rx="1.5" /><path d="M1.5 6h13" /></>
                : <><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3H6l1.5 1.5h5A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5z" /></>}
        </svg>
    );
}

export function ProjectSidebar({ sections, route, activeProject, chats, inboxCount, onNewProject, onOpenSearch, onOpenSettings, onClassicLook, className }: ProjectSidebarProps) {
    const taskId = activeTaskId(route);
    return (
        <nav aria-label="Projects" data-testid="projects-sidebar"
            className={cn('flex h-full flex-none flex-col border-r border-[#e0e0e0] bg-[#f7f7f7] dark:border-[#2b2b2b] dark:bg-[#181818]', className ?? 'w-[272px]')}>
            <div className="flex items-center justify-between gap-2 px-3 pb-2 pt-3">
                <span className="text-[15px] font-bold text-[#1e1e1e] dark:text-[#e0e0e0]">CoC</span>
                {onOpenSearch && <button type="button" onClick={onOpenSearch} data-testid="projects-search"
                    className="rounded-md border border-[#d4d4d4] bg-white px-2 py-0.5 text-[12px] text-[#616161] hover:border-[#a0a0a0] dark:border-[#3c3c3c] dark:bg-[#1e1e1e] dark:text-[#a0a0a0]">
                    Search Ctrl K
                </button>}
            </div>
            <div className="flex flex-col gap-0.5 px-2">
                {activeProject && (
                    <a href={newChatHash(activeProject.selectionId)} data-testid="projects-new-thread"
                        className="mb-1 rounded-lg border border-[#d4d4d4] bg-white px-3 py-1.5 text-[13px] font-semibold text-[#1e1e1e] no-underline hover:border-[#a0a0a0] dark:border-[#3c3c3c] dark:bg-[#1e1e1e] dark:text-[#e0e0e0]">
                        + New thread
                    </a>
                )}
                <a href={INBOX_HASH} data-testid="projects-inbox" className={cn(ROW, 'justify-between no-underline', route.kind === 'inbox' && ACTIVE)}>
                    <span>Inbox</span>
                    {inboxCount > 0 && <span className="rounded-full bg-[#c2410c] px-1.5 text-[11px] font-semibold text-white">{inboxCount}</span>}
                </a>
            </div>
            <div className="mt-2 min-h-0 flex-1 overflow-y-auto px-2 pb-2">
                <div className="flex items-center justify-between px-2 pb-1 pt-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-[#616161] dark:text-[#a0a0a0]">Projects</span>
                    <button type="button" onClick={onNewProject} data-testid="projects-new-project" aria-label="New project"
                        className="rounded px-1.5 text-[15px] leading-none text-[#616161] hover:bg-[#e0e0e0] dark:text-[#a0a0a0] dark:hover:bg-[#37373d]">
                        +
                    </button>
                </div>
                {sections.map(section => (
                    <div key={section.label} data-testid="projects-section" data-remote={section.remote ? 'true' : undefined}>
                        {(section.remote || sections.length > 1) && (
                            <div className="px-2 pb-0.5 pt-2 text-[11px] text-[#616161] dark:text-[#a0a0a0]">
                                {section.remote ? `${section.label} (remote server)` : section.label}
                            </div>
                        )}
                        {section.projects.length === 0 && (
                            <div className="px-2 py-1 text-[12px] text-[#616161] dark:text-[#a0a0a0]">No projects yet.</div>
                        )}
                        {section.projects.map(project => {
                            const open = activeProject?.selectionId === project.selectionId;
                            return (
                                <div key={project.selectionId}>
                                    <a href={projectHash(project.selectionId)} data-testid="projects-project-row" data-project-id={project.selectionId}
                                        className={cn(ROW, 'no-underline', open && route.kind === 'project' && ACTIVE, project.offline && 'opacity-60')}>
                                        <ProjectGlyph kind={project.kind} />
                                        <span className="truncate">{project.name}</span>
                                        {project.offline && <span className="ml-auto text-[11px] text-[#616161]">offline</span>}
                                    </a>
                                    {open && (
                                        <div className="mb-1 ml-3 border-l border-[#d4d4d4] pl-1.5 dark:border-[#3c3c3c]" data-testid="projects-thread-list">
                                            {chats.length === 0 && (
                                                <div className="px-2 py-1 text-[12px] text-[#616161] dark:text-[#a0a0a0]">No threads yet.</div>
                                            )}
                                            {chats.slice(0, 30).map(chat => (
                                                <div key={chat.summary.id}>
                                                    <a href={chatHash(project.selectionId, chat.summary.id)} data-testid="projects-thread-row"
                                                        className={cn(ROW, 'no-underline text-[12.5px]', taskId === chat.summary.id && ACTIVE)}>
                                                        <ThreadStateDot state={chat.state} />
                                                        <span className="truncate">{chat.title}</span>
                                                        {chat.threads.length > 0 && (
                                                            <span className="ml-auto flex-none text-[11px] text-[#616161] dark:text-[#a0a0a0]">{chat.threads.length}</span>
                                                        )}
                                                    </a>
                                                    {chat.threads.map(thread => (
                                                        <a key={thread.summary.id} href={chatHash(project.selectionId, thread.summary.id)} data-testid="projects-subthread-row"
                                                            style={{ paddingLeft: 20 + thread.depth * 12 }}
                                                            className={cn(ROW, 'no-underline text-[12px]', taskId === thread.summary.id && ACTIVE)}>
                                                            <ThreadStateDot state={thread.state} />
                                                            <span className="truncate">{thread.title}</span>
                                                        </a>
                                                    ))}
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                ))}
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
