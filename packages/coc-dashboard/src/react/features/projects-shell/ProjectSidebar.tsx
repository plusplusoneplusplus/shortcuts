import { requestNewChatFocus } from '../chat/newChatFocus';
import { ProjectListProblem, type ProjectListState } from './ProjectListStatus';
/**
 * ProjectSidebar — the Projects shell's left column, laid out like the Claude app: New, Search, Projects, Artifacts,
 * Scheduled and Inbox at the top, then Pinned projects and chats, the projects (repo groups) per server, then Recents
 * (global chats, which belong to no project), and a collapsed Repos section that keeps single repos and their chats
 * reachable.
 */

import { useState, type DragEvent, type ReactNode, type KeyboardEvent } from 'react';
import { cn } from '../../ui';
import { openQuickSwitcher } from '../../layout/quick-switcher/quickSwitcherEvents';
import { useResizablePanel } from '../../hooks/ui/useResizablePanel';
import { ThreadStateDot } from './ThreadStateDot';
import { ProjectIcon } from './projectAppearance';
import { ProjectMenuButton, ProjectRenameInput, type ProjectMenuAction } from './ProjectMenu';
import { RemoteStatusDot } from '../remote-shell/RemoteStatusDot';
import { RemoteSectionError } from './RemoteSectionError';
import { RemoteSectionBoundary, ServerOfflineNote } from './RemoteSectionStatus';
import { OFFLINE_SETTLE_MS } from '../remote-shell/useDelayedFlag';
import { useProjectChats } from './useProjectChats';
import type { PinnedThread } from './usePinnedThreads';
import {
    GLOBAL_WORKSPACE_ID,
    ARTIFACTS_HASH,
    INBOX_HASH,
    PLUGINS_HASH,
    MESSAGES_HASH,
    NEW_GLOBAL_CHAT_HASH,
    PROJECTS_HASH,
    SCHEDULED_HASH,
    SEARCH_HASH,
    chatHash,
    panelThreadFromHash,
    pinKey,
    projectHash,
    reorderIds,
    resolvePinned,
    type ProjectSection,
    type ShellChat,
    type ShellProject,
    type ShellRoute,
} from './projectsModel';
import { tr } from '../../../i18n';

export const REPOS_OPEN_KEY = 'coc-projects-shell-repos-open';
/** Selection ids of repos whose chats show nested under their row. */
export const REPOS_EXPANDED_KEY = 'coc-projects-shell-repos-expanded';
/** Chats shown under an expanded repo before "Show more". */
export const REPO_SIDEBAR_CHATS = 5;
/** Summaries read per expanded repo (chats plus their threads). */
export const REPO_SIDEBAR_READ_LIMIT = 30;
export const ARCHIVED_OPEN_KEY = 'coc-projects-shell-archived-open';
export const SIDEBAR_WIDTH_KEY = 'coc-projects-shell-sidebar-width';
export const SIDEBAR_DEFAULT_WIDTH = 264;
export const SIDEBAR_MIN_WIDTH = 200;
export const SIDEBAR_MAX_WIDTH = 480;
const KEYBOARD_STEP = 16;

export interface ProjectSidebarProps {
    /** Projects (repo groups) per server: Local first. */
    projectSections: ProjectSection[];
    /** Whether the project list has loaded; "Create your first project" shows only once it has, with no projects. Default ready. */
    projectsState?: ProjectListState;
    /** Single repos, for the collapsed Repos section. */
    repos: ShellProject[];
    /** Global chats (no project), newest first. */
    recents: ShellChat[];
    route: ShellRoute;
    /** Selection id of the project or repo the main pane shows, if any. */
    activeSelectionId: string | null;
    inboxCount: number;
    /** Unread Teams messages; `null` hides Messages (Teams chats not set up). */
    messagesUnread?: number | null;
    /** Pin keys (see `pinKey`), newest pin first: projects (and chat keys an older browser kept, until moved to the server). */
    pinned: string[];
    /** Pinned threads and chats, saved on the server, newest pin first (`usePinnedThreads`). */
    pinnedThreads?: PinnedThread[];
    /** Pin a chat from Recents (saved on the server). */
    onPinChat?: (chatId: string) => void;
    /** Unpin a thread from the Pinned list. */
    onUnpinThread?: (thread: PinnedThread) => void;
    /** Selection ids of projects with chats running or queued. */
    runningProjects?: ReadonlySet<string>;
    onTogglePin: (key: string) => void;
    /**
     * A project was dragged (or moved with Alt+Up/Down) within its list: the
     * list's projects and their new order, by selection id. Only projects whose
     * server keeps an order (`sortOrder` set) can move. Without it, rows don't drag.
     */
    onReorderProjects?: (projects: ShellProject[], newOrder: string[]) => void;
    onNewProject: () => void;
    /** Reload the project lists (Retry on a remote server whose list failed to load). */
    onRetryProjects?: (serverId?: string) => void | Promise<void>;
    /** Archived projects, listed under a collapsed Archived section. */
    archived?: ShellProject[];
    /**
     * A project's ⋯ menu picked something other than Pin and Rename (those the sidebar handles: Pin through
     * onTogglePin, Rename inline). Without it, project rows keep the plain pin button and have no menu.
     */
    onProjectAction?: (action: Exclude<ProjectMenuAction, 'pin' | 'rename'>, project: ShellProject) => void;
    /** Save an inline rename; reject to keep the field open with the error. */
    onRenameProject?: (project: ShellProject, name: string) => Promise<void>;
    /** Footer below the scrolling list (the Projects shell passes its AccountMenu). */
    footer?: ReactNode;
    /** Overrides the column width (the phone drawer passes its own); the column is then not resizable. */
    className?: string;
    /**
     * macOS desktop app: the window has no native title bar and the traffic lights sit over the top-left corner, so
     * the header row clears them and acts as the window's drag handle (double-click zooms).
     */
    macTitleBar?: boolean;
    /**
     * Title bar controls (sidebar toggle, Back, Forward) for the header row:
     * right after the traffic lights on macOS, right of the CoC title elsewhere.
     */
    titleBarNav?: ReactNode;
}

const ROW = 'flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 [@media(pointer:coarse)]:py-2 text-left text-[13px] text-[#1e1e1e] no-underline dark:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2a2d2e]';
const ACTIVE = 'bg-[#e4e4e4] dark:bg-[#37373d] font-semibold';
const HEADING = 'flex w-full items-center gap-1 px-2 pb-1 pt-3 text-[11.5px] font-medium text-[#616161] dark:text-[#a0a0a0]';

function Icon({ name }: { name: 'new' | 'search' | 'projects' | 'artifacts' | 'scheduled' | 'inbox' | 'plugins' | 'messages' | 'group' | 'repo' | 'chat' }) {
    const paths: Record<typeof name, JSX.Element> = {
        new: <path d="M8 3v10M3 8h10" />,
        search: <><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5 14 14" /></>,
        projects: <><rect x="2" y="3" width="12" height="3" rx="1" /><rect x="2.5" y="6" width="11" height="7" rx="1" /></>,
        artifacts: <><path d="M4 2h5.5L12 4.5V14H4z" /><path d="M9.5 2v2.5H12M6 8h4M6 10.5h4" /></>,
        scheduled: <><circle cx="8" cy="8" r="5.75" /><path d="M8 4.75V8l2.25 1.5" /></>,
        chat: <path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" />,
        inbox: <><path d="M2 9.5 3.8 3.5h8.4L14 9.5V13H2z" /><path d="M2 9.5h3.5l1 1.5h3l1-1.5H14" /></>,
        plugins: <path d="M6 2h4v3h3v4h-3v4H6V9H3V5h3z" />,
        messages: <><path d="M2.5 3.5h11v7.5H7l-3 2.5V11H2.5z" /><path d="M5 6.25h6M5 8.5h4" /></>,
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

function PinButton({ pinned, label, onClick }: { pinned: boolean; label: string; onClick: () => void }) {
    return (
        <button type="button" onClick={onClick} aria-label={`${pinned ? tr('projects.unpin') : tr('projects.pin')} ${label}`} aria-pressed={pinned} title={pinned ? tr('projects.unpin') : tr('projects.pin')}
            data-testid="projects-pin-toggle"
            className="pointer-events-none absolute right-1 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-[#616161] opacity-0 hover:bg-[#dcdcdc] focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 [@media(pointer:coarse)]:hidden dark:text-[#a0a0a0] dark:hover:bg-[#3a3a3a]">
            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill={pinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
                <path d="M6 2h4l-.5 4 2.5 2.5H4L6.5 6zM8 8.5V14" />
            </svg>
        </button>
    );
}

function readOpen(key: string): boolean {
    try { return window.localStorage.getItem(key) === '1'; } catch { return false; }
}

function readExpandedRepos(): string[] {
    try {
        const parsed: unknown = JSON.parse(window.localStorage.getItem(REPOS_EXPANDED_KEY) ?? '[]');
        return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
    } catch { return []; }
}

/**
 * A repo under Repos: the row opens the repo page, the chevron shows or hides its newest chats nested below (read
 * only while shown, re-read on server change signals), then "Show more" to the repo page's full list.
 */
function RepoRow({ repo, active, expanded, taskId, onToggle, onOpen }: {
    repo: ShellProject; active: boolean; expanded: boolean; taskId: string | null; onToggle: () => void; onOpen: () => void;
}) {
    return (
        <div data-testid="projects-repo" data-repo-id={repo.selectionId}>
            <div className="group relative">
                <a href={projectHash(repo.selectionId)} data-testid="projects-repo-row" onClick={onOpen}
                    className={cn(ROW, 'py-1 pr-8 [@media(hover:none)]:pr-12 [@media(pointer:coarse)]:pr-12', active && ACTIVE, repo.offline && 'opacity-60')}>
                    <Icon name="repo" />
                    <span className="truncate">{repo.name}</span>
                    {repo.serverLabel && <span className="ml-auto truncate text-[11px] text-[#8a8a8a]">{repo.serverLabel}</span>}
                </a>
                <button type="button" onClick={onToggle} aria-expanded={expanded}
                    aria-label={expanded ? tr('projects.hideNameChats', { name: repo.name }) : tr('projects.showNameChats', { name: repo.name })} title={expanded ? tr('projects.hideChats') : tr('projects.showChats')}
                    data-testid="projects-repo-expand"
                    className={cn('absolute right-1 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-[#616161] hover:bg-[#dcdcdc] focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 [@media(hover:none)]:h-9 [@media(hover:none)]:w-9 [@media(pointer:coarse)]:h-9 [@media(pointer:coarse)]:w-9 dark:text-[#a0a0a0] dark:hover:bg-[#3a3a3a]',
                        expanded ? 'opacity-100' : '[@media(hover:hover)_and_(pointer:fine)]:pointer-events-none [@media(hover:hover)_and_(pointer:fine)]:opacity-0')}>
                    <Chevron open={expanded} />
                </button>
            </div>
            {expanded && <RepoChats repo={repo} taskId={taskId} />}
        </div>
    );
}

function RepoChats({ repo, taskId }: { repo: ShellProject; taskId: string | null }) {
    // Summaries include threads (child chats), so read a few pages' worth more than shown.
    const { chats, truncated, loaded, error } = useProjectChats(repo.selectionId, repo.workspaceId, REPO_SIDEBAR_READ_LIMIT);
    const shown = chats.slice(0, REPO_SIDEBAR_CHATS);
    const NOTE = 'py-1 pl-[34px] pr-2 text-[12px] text-[#8a8a8a]';
    return (
        <div data-testid="projects-repo-chats">
            {!loaded && !error && <div className={NOTE}>{tr('common.loading')}</div>}
            {error && !loaded && <div className={NOTE} title={error}>{tr('projects.couldntLoadChats')}</div>}
            {loaded && chats.length === 0 && <div className={NOTE}>{tr('projects.noChatsYet')}</div>}
            {shown.map(chat => (
                <a key={chat.summary.id} href={chatHash(repo.selectionId, chat.summary.id)} data-testid="projects-repo-chat-row"
                    className={cn(ROW, 'py-1 pl-[34px]', taskId === chat.summary.id && ACTIVE)}>
                    <span className="min-w-0 flex-1 truncate">{chat.title}</span>
                    {chat.state !== 'done' && <ThreadStateDot state={chat.state} />}
                </a>
            ))}
            {(chats.length > REPO_SIDEBAR_CHATS || truncated) && (
                <a href={projectHash(repo.selectionId)} data-testid="projects-repo-show-more"
                    className="flex w-full items-center rounded-md py-1 pl-[34px] pr-2 text-left text-[12px] text-[#616161] no-underline hover:bg-[#e8e8e8] dark:text-[#a0a0a0] dark:hover:bg-[#2a2d2e]">
                    {tr('common.showMore')}
                </a>
            )}
        </div>
    );
}

export function ProjectSidebar({
    projectSections, projectsState = 'ready', repos, recents, route, activeSelectionId, inboxCount, messagesUnread = null, pinned, pinnedThreads = [], onPinChat, onUnpinThread, runningProjects, onTogglePin, onReorderProjects,
    onNewProject, onRetryProjects, footer, className, macTitleBar = false, titleBarNav, archived = [], onProjectAction, onRenameProject,
}: ProjectSidebarProps) {
    const [reposOpen, setReposOpen] = useState(() => readOpen(REPOS_OPEN_KEY));
    const [archivedOpen, setArchivedOpen] = useState(() => readOpen(ARCHIVED_OPEN_KEY));
    const [expandedRepos, setExpandedRepos] = useState<string[]>(readExpandedRepos);
    const [renamingId, setRenamingId] = useState<string | null>(null);
    const [recentsOpen, setRecentsOpen] = useState(true);
    const resizable = className === undefined;
    const { width, isDragging, handleMouseDown, handleTouchStart, resetWidth, setSize } = useResizablePanel({
        initialWidth: SIDEBAR_DEFAULT_WIDTH,
        minWidth: SIDEBAR_MIN_WIDTH,
        maxWidth: SIDEBAR_MAX_WIDTH,
        storageKey: resizable ? SIDEBAR_WIDTH_KEY : undefined,
    });
    const onHandleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
        if (e.key === 'ArrowLeft') { e.preventDefault(); setSize(width - KEYBOARD_STEP); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); setSize(width + KEYBOARD_STEP); }
    };
    const taskId = route.kind === 'chat' ? route.taskId : null;
    const newGlobal = route.kind === 'new-chat' && route.selectionId === GLOBAL_WORKSPACE_ID;
    const showServerLabels = projectSections.length > 1;
    const projectCount = projectSections.reduce((n, s) => n + s.projects.length, 0);
    // Projects first (each server's pinned projects can be dragged into order), then pinned threads.
    const pinnedEntries = resolvePinned(pinned, projectSections.flatMap(s => s.projects), [])
        .flatMap(entry => (entry.kind === 'project' ? [entry] : []));
    const isPinned = (key: string) => pinned.includes(key);
    const pinnedChatIds = new Set(pinnedThreads.map(t => t.threadId));
    // A pinned chat shows only under Pinned.
    const unpinnedRecents = recents.filter(chat => !chat.summary.pinnedAt && !pinnedChatIds.has(chat.summary.id)
        && !isPinned(pinKey({ kind: 'chat', taskId: chat.summary.id })));
    const panelThread = panelThreadFromHash(typeof window === 'undefined' ? '' : window.location.hash);
    const isActiveThread = (t: PinnedThread) => (t.project
        ? activeSelectionId === t.project.selectionId && (panelThread === t.threadId || taskId === t.threadId)
        : taskId === t.threadId);
    // A pinned project shows only under Pinned, as a single row.
    const unpinnedSections = projectSections.map(section => ({
        ...section, projects: section.projects.filter(project => !isPinned(pinKey({ kind: 'project', selectionId: project.selectionId }))),
    }));

    const persistToggle = (key: string, set: (fn: (open: boolean) => boolean) => void) => () => {
        set(open => {
            try { window.localStorage.setItem(key, open ? '0' : '1'); } catch { /* private mode */ }
            return !open;
        });
    };
    // Drag to reorder: a row moves only within its own list (Pinned per server, or one server's section).
    const [dragging, setDragging] = useState<{ list: string; id: string } | null>(null);
    const [dropAt, setDropAt] = useState<{ id: string; position: 'above' | 'below' } | null>(null);
    const endDrag = () => { setDragging(null); setDropAt(null); };
    /** Props that make a row draggable within `list` (the projects of one list, in order). */
    const reorderProps = (listKey: string, list: ShellProject[], project: ShellProject) => {
        if (!onReorderProjects || project.sortOrder === undefined || list.length < 2) {return {};}
        const ids = list.map(p => p.selectionId);
        const move = (next: string[] | null) => { if (next) {onReorderProjects(list, next);} };
        return {
            draggable: true,
            'data-reorderable': 'true',
            onDragStart: (e: DragEvent<HTMLDivElement>) => {
                e.dataTransfer.effectAllowed = 'move';
                setDragging({ list: listKey, id: project.selectionId });
            },
            onDragOver: (e: DragEvent<HTMLDivElement>) => {
                if (!dragging || dragging.list !== listKey) {return;}
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                const rect = e.currentTarget.getBoundingClientRect();
                const position = e.clientY < rect.top + rect.height / 2 ? 'above' : 'below';
                if (dropAt?.id !== project.selectionId || dropAt.position !== position) {setDropAt({ id: project.selectionId, position });}
            },
            onDrop: (e: DragEvent<HTMLDivElement>) => {
                if (!dragging || dragging.list !== listKey) {return;}
                e.preventDefault();
                const rect = e.currentTarget.getBoundingClientRect();
                move(reorderIds(ids, dragging.id, project.selectionId, e.clientY < rect.top + rect.height / 2 ? 'above' : 'below'));
                endDrag();
            },
            onDragEnd: endDrag,
            onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
                if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) {return;}
                const at = ids.indexOf(project.selectionId);
                const target = ids[e.key === 'ArrowUp' ? at - 1 : at + 1];
                if (!target) {return;}
                e.preventDefault();
                move(reorderIds(ids, project.selectionId, target, e.key === 'ArrowUp' ? 'above' : 'below'));
            },
        };
    };
    /** The line that shows where a dragged row will land. */
    const dropLine = (project: ShellProject) => dropAt?.id === project.selectionId && dragging && dragging.id !== project.selectionId ? (
        <span aria-hidden="true" data-testid="projects-drop-line"
            className={cn('pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-[#5b4bdb] dark:bg-[#8577f5]', dropAt.position === 'above' ? '-top-px' : '-bottom-px')} />
    ) : null;
    const draggingClass = (project: ShellProject) => dragging?.id === project.selectionId && 'opacity-50';
    // Pinned projects, one list per server.
    const pinnedProjectLists = new Map<string, ShellProject[]>();
    for (const entry of pinnedEntries) {
        if (entry.kind !== 'project' || entry.project.pinned !== true) {continue;}
        const listKey = `pinned:${entry.project.baseUrl ?? ''}`;
        pinnedProjectLists.set(listKey, [...(pinnedProjectLists.get(listKey) ?? []), entry.project]);
    }

    const toggleRepos = persistToggle(REPOS_OPEN_KEY, setReposOpen);
    const toggleRepo = (selectionId: string) => setExpandedRepos(list => {
        const next = list.includes(selectionId) ? list.filter(id => id !== selectionId) : [...list, selectionId];
        try { window.localStorage.setItem(REPOS_EXPANDED_KEY, JSON.stringify(next)); } catch { /* private mode */ }
        return next;
    });
    const toggleArchived = persistToggle(ARCHIVED_OPEN_KEY, setArchivedOpen);

    /** A project row: inline rename field, or the link with its ⋯ menu (or plain pin button when there is no menu). */
    const projectRow = (project: ShellProject, testId: string, extra?: ReactNode) => {
        const key = pinKey({ kind: 'project', selectionId: project.selectionId });
        if (renamingId === project.selectionId && onRenameProject) {
            return (
                <ProjectRenameInput project={project} onCancel={() => setRenamingId(null)}
                    onSubmit={async name => { await onRenameProject(project, name); setRenamingId(null); }} />
            );
        }
        return (
            <>
                <a href={projectHash(project.selectionId)}
                    data-testid={testId} data-project-id={project.selectionId}
                    className={cn(ROW, 'pr-8', onProjectAction && '[@media(hover:none)]:pr-12 [@media(pointer:coarse)]:pr-12', activeSelectionId === project.selectionId && ACTIVE, project.offline && 'opacity-60')}>
                    <ProjectIcon icon={project.icon} color={project.color} />
                    <span className="truncate">{project.name}</span>
                    {runningProjects?.has(project.selectionId) && (
                        <span className="ml-auto flex flex-none items-center gap-1 text-[11px] text-[#8a8a8a] [@media(hover:hover)_and_(pointer:fine)]:group-hover:invisible" data-testid="projects-project-running">
                            <span aria-hidden="true" className="h-2.5 w-2.5 animate-spin rounded-full border-[1.5px] border-[#5b4bdb] border-t-transparent" />
                            {tr('projects.running')}
                        </span>
                    )}
                    {extra}
                </a>
                {onProjectAction ? (
                    <ProjectMenuButton project={project} pinned={isPinned(key)} onAction={action => {
                        if (action === 'pin') {onTogglePin(key);}
                        else if (action === 'rename') { if (onRenameProject) {setRenamingId(project.selectionId);} }
                        else {onProjectAction(action, project);}
                    }} />
                ) : (
                    <PinButton pinned={isPinned(key)} label={project.name} onClick={() => onTogglePin(key)} />
                )}
            </>
        );
    };

    return (
        <nav aria-label={tr('projects.coC')} data-testid="projects-sidebar"
            className={cn('relative flex h-full flex-none flex-col border-r border-[#e0e0e0] bg-[#f7f7f7] dark:border-[#2b2b2b] dark:bg-[#181818]', className, isDragging && 'select-none')}
            style={resizable ? { width } : undefined}>
            {macTitleBar ? (
                // Like the Claude app: the controls sit right after the traffic lights, no title.
                <div className="drag-region flex h-10 flex-none items-center pl-[84px] pr-2 text-[15px] font-bold text-[#1e1e1e] dark:text-[#e0e0e0]"
                    data-testid="projects-sidebar-titlebar">{titleBarNav ?? tr('projects.coC')}</div>
            ) : (
                <div className="drag-region flex items-center px-4 pb-1 pt-3 text-[15px] font-bold text-[#1e1e1e] dark:text-[#e0e0e0]">
                    <span className="min-w-0 flex-1 truncate">{tr('projects.coC')}</span>
                    {titleBarNav}
                </div>
            )}
            <div className="flex flex-col gap-0.5 px-2 pt-1">
                <a href={NEW_GLOBAL_CHAT_HASH} onClick={requestNewChatFocus} data-testid="projects-new-chat" className={cn(ROW, newGlobal && ACTIVE)}>
                    <Icon name="new" /><span>{tr('projects.newChat')}</span>
                </a>
                <a href={SEARCH_HASH} onClick={event => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) { event.preventDefault(); openQuickSwitcher(); } }} data-testid="projects-search" className={cn(ROW, route.kind === 'search' && ACTIVE)}>
                    <Icon name="search" /><span>{tr('common.search')}</span>
                </a>
                <a href={PROJECTS_HASH} data-testid="projects-all" className={cn(ROW, route.kind === 'projects' && ACTIVE)}>
                    <Icon name="projects" /><span>{tr('projects.projects')}</span>
                </a>
                <a href={ARTIFACTS_HASH} data-testid="projects-artifacts" className={cn(ROW, route.kind === 'artifacts' && ACTIVE)}>
                    <Icon name="artifacts" /><span>{tr('projects.artifacts')}</span>
                </a>
                <a href={SCHEDULED_HASH} data-testid="projects-scheduled" className={cn(ROW, route.kind === 'scheduled' && ACTIVE)}>
                    <Icon name="scheduled" /><span>{tr('projects.scheduled')}</span>
                </a>
                <a href={INBOX_HASH} data-testid="projects-inbox" className={cn(ROW, route.kind === 'inbox' && ACTIVE)}>
                    <Icon name="inbox" /><span className="flex-1">{tr('projects.inbox')}</span>
                    {inboxCount > 0 && <span className="rounded-full bg-[#c2410c] px-1.5 text-[11px] font-semibold text-white">{inboxCount}</span>}
                </a>
                <a href={PLUGINS_HASH} data-testid="projects-plugins" className={cn(ROW, route.kind === 'plugins' && ACTIVE)}>
                    <Icon name="plugins" /><span>{tr('projects.pluginsSkills')}</span>
                </a>
                {messagesUnread !== null && (
                    <a href={MESSAGES_HASH} data-testid="projects-messages" className={cn(ROW, route.kind === 'messages' && ACTIVE)}>
                        <Icon name="messages" /><span className="flex-1">{tr('projects.messages')}</span>
                        {messagesUnread > 0 && <span data-testid="projects-messages-unread" className="rounded-full bg-[#5b4bdb] px-1.5 text-[11px] font-semibold text-white">{messagesUnread}</span>}
                    </a>
                )}
            </div>

            <div className="mt-1 min-h-0 flex-1 overflow-y-auto px-2 pb-2">
                {(pinnedEntries.length > 0 || pinnedThreads.length > 0) && (
                    <div data-testid="projects-pinned">
                        <div className={HEADING}><span>{tr('projects.pinned2')}</span></div>
                        {pinnedEntries.map(entry => {
                            const listKey = `pinned:${entry.project.baseUrl ?? ''}`;
                            const list = pinnedProjectLists.get(listKey);
                            return (
                            <div key={entry.key} className={cn('group relative', draggingClass(entry.project))}
                                {...(list ? reorderProps(listKey, list, entry.project) : {})}>
                                {dropLine(entry.project)}
                                {projectRow(entry.project, 'projects-pinned-row')}
                            </div>
                            );
                        })}
                        {pinnedThreads.map(thread => (
                            <div key={thread.key} className="group relative">
                                <a href={thread.href} data-testid="projects-pinned-thread" data-thread-id={thread.threadId}
                                    className={cn(ROW, 'pr-8', isActiveThread(thread) && ACTIVE)}>
                                    <Icon name="chat" />
                                    <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                                    {thread.project && <span data-testid="projects-pinned-thread-project" className="max-w-[40%] flex-none truncate text-[11px] text-[#8a8a8a]">{thread.project.name}</span>}
                                    {thread.state !== 'done' && <ThreadStateDot state={thread.state} />}
                                </a>
                                {onUnpinThread && <PinButton pinned label={thread.title} onClick={() => onUnpinThread(thread)} />}
                            </div>
                        ))}
                    </div>
                )}
                <div className={HEADING}>
                    <span className="flex-1">{tr('projects.projects')}</span>
                    <button type="button" onClick={onNewProject} data-testid="projects-new-project" aria-label={tr('projects.newProject')}
                        className="tap-target rounded px-1.5 text-[15px] leading-none text-[#616161] hover:bg-[#e0e0e0] dark:text-[#a0a0a0] dark:hover:bg-[#37373d]">
                        +
                    </button>
                </div>
                {projectCount === 0 && projectsState !== 'ready' && (
                    <ProjectListProblem state={projectsState} retry={onRetryProjects} className="px-2 py-1 text-[12px] text-[#616161] dark:text-[#a0a0a0]" />
                )}
                {projectCount === 0 && projectsState === 'ready' && (
                    <button type="button" onClick={onNewProject} className="px-2 py-1 text-left text-[12px] text-[#5b4bdb] hover:underline dark:text-[#8577f5]">
                        {tr('projects.createYourFirstProject')}
                    </button>
                )}
                {unpinnedSections.map(section => (
                    section.projects.length === 0 && !section.error ? null : (
                        <RemoteSectionBoundary key={section.label} section={section} onRetry={onRetryProjects}>{state => (
                        <div data-testid="projects-section" data-remote={section.remote ? 'true' : undefined}>
                            {(showServerLabels || (section.error && !section.error.unreachable) || state.offline) && (
                                <div className="flex items-center gap-1.5 px-2 pb-0.5 pt-1.5 text-[11px] text-[#8a8a8a]">
                                    {section.remote && <RemoteStatusDot serverId={section.serverId} label={section.label}
                                        fallbackStatus={section.connection} fallbackBaseUrl={section.baseUrl} settleMs={OFFLINE_SETTLE_MS} retrying={state.retrying} />}
                                    <span className="min-w-0 truncate">{section.remote ? tr('projects.labelRemote', { label: section.label }) : section.label}</span>
                                </div>
                            )}
                            {state.offline
                                ? <ServerOfflineNote label={section.label} state={state} className="px-2 pb-1" />
                                : section.error && !section.error.unreachable && <RemoteSectionError error={section.error} onRetry={onRetryProjects} className="px-2 pb-1" />}
                            {section.projects.map(project => (
                                <div key={project.selectionId} className={cn('group relative', draggingClass(project), state.offline && !project.offline && 'opacity-60')}
                                    {...reorderProps(`section:${section.label}`, section.projects, project)}>
                                    {dropLine(project)}
                                    {projectRow(project, 'projects-project-row',
                                        project.offline ? <span className="ml-auto text-[11px] text-[#616161] dark:text-[#a0a0a0]">{tr('projects.offline')}</span> : undefined)}
                                </div>
                            ))}
                        </div>
                        )}</RemoteSectionBoundary>
                    )
                ))}

                <button type="button" className={HEADING} onClick={() => setRecentsOpen(o => !o)} aria-expanded={recentsOpen} data-testid="projects-recents-toggle">
                    <span>{tr('projects.recents')}</span><Chevron open={recentsOpen} />
                </button>
                {recentsOpen && (
                    <div data-testid="projects-recents">
                        {unpinnedRecents.length === 0 && <div className="px-2 py-1 text-[12px] text-[#8a8a8a]">{tr('projects.noChatsYet2')}</div>}
                        {unpinnedRecents.slice(0, 40).map(chat => (
                            <div key={chat.summary.id} className="group relative">
                                <a href={chatHash(GLOBAL_WORKSPACE_ID, chat.summary.id)} data-testid="projects-recent-row"
                                    className={cn(ROW, 'py-1 pr-8', taskId === chat.summary.id && ACTIVE)}>
                                    <span className="min-w-0 flex-1 truncate">{chat.title}</span>
                                    {chat.state !== 'done' && <ThreadStateDot state={chat.state} />}
                                </a>
                                {onPinChat && <PinButton pinned={false} label={chat.title} onClick={() => onPinChat(chat.summary.id)} />}
                            </div>
                        ))}
                    </div>
                )}

                {archived.length > 0 && (
                    <>
                        <button type="button" className={HEADING} onClick={toggleArchived} aria-expanded={archivedOpen} data-testid="projects-archived-toggle">
                            <span>{tr('projects.archived')}</span><Chevron open={archivedOpen} />
                            <span className="ml-auto text-[11px] font-normal">{archived.length}</span>
                        </button>
                        {archivedOpen && (
                            <div data-testid="projects-archived">
                                {archived.map(project => (
                                    <div key={project.selectionId} className="group relative opacity-75">
                                        <a href={projectHash(project.selectionId)} data-testid="projects-archived-row" data-project-id={project.selectionId}
                                            className={cn(ROW, 'py-1 pr-8', activeSelectionId === project.selectionId && ACTIVE)}>
                                            <ProjectIcon icon={project.icon} color={project.color} />
                                            <span className="truncate">{project.name}</span>
                                            {project.serverLabel && <span className="ml-auto truncate text-[11px] text-[#8a8a8a]">{project.serverLabel}</span>}
                                        </a>
                                        {onProjectAction && (
                                            <ProjectMenuButton project={project} pinned={false} onAction={action => {
                                                if (action !== 'pin' && action !== 'rename') {onProjectAction(action, project);}
                                            }} />
                                        )}
                                    </div>
                                ))}
                            </div>
                        )}
                    </>
                )}

                {repos.length > 0 && (
                    <>
                        <button type="button" className={HEADING} onClick={toggleRepos} aria-expanded={reposOpen} data-testid="projects-repos-toggle">
                            <span>{tr('projects.repos')}</span><Chevron open={reposOpen} />
                            <span className="ml-auto text-[11px] font-normal">{repos.length}</span>
                        </button>
                        {reposOpen && (
                            <div data-testid="projects-repos">
                                {repos.map(repo => (
                                    <RepoRow key={repo.selectionId} repo={repo} taskId={taskId}
                                        active={activeSelectionId === repo.selectionId}
                                        expanded={expandedRepos.includes(repo.selectionId)}
                                        onToggle={() => toggleRepo(repo.selectionId)}
                                        onOpen={() => { if (!expandedRepos.includes(repo.selectionId)) {toggleRepo(repo.selectionId);} }} />
                                ))}
                            </div>
                        )}
                    </>
                )}
            </div>
            {footer}
            {resizable && (
                // Starts below the header row so it never overlaps the window drag region.
                <div role="separator" aria-orientation="vertical" aria-label={tr('projects.resizeSidebar')}
                    aria-valuenow={width} aria-valuemin={SIDEBAR_MIN_WIDTH} aria-valuemax={SIDEBAR_MAX_WIDTH}
                    tabIndex={0} title={tr('projects.dragToResizeDoubleClickTo')}
                    data-testid="projects-sidebar-resize-handle"
                    onMouseDown={handleMouseDown} onTouchStart={handleTouchStart}
                    onDoubleClick={resetWidth} onKeyDown={onHandleKeyDown}
                    className={cn('absolute -right-[3px] bottom-0 top-10 z-10 w-[5px] cursor-col-resize transition-colors hover:bg-[#5b4bdb]/30 focus-visible:bg-[#5b4bdb]/50 focus-visible:outline-none [@media(pointer:coarse)]:hidden',
                        isDragging && 'bg-[#5b4bdb]/50')} />
            )}
        </nav>
    );
}
