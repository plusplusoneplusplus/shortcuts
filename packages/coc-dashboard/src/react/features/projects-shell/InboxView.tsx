/**
 * Inbox — threads that need you (an unanswered question) or failed in the
 * last day, plus what is working now, across every project on this computer.
 *
 * Two sources, merged into one list:
 *   - this server's chats (`processes.summaries`), and
 *   - each local project's sandbox threads, read the same way its Threads
 *     panel reads them (`remote-chats`). Those threads may run on this
 *     computer or on a remote server, whose chats this server's process list
 *     never holds. A chat in a sandbox here that a project lists comes from
 *     the project's listing only, so it shows once, under the project's name.
 */

import { inboxProjects, inboxProjectsKey } from './projectStatus';
export { inboxProjects } from './projectStatus';
import { chatReads } from '../../api/chatReads';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SandboxThread } from '@plusplusoneplusplus/coc-api';
import type { AIProcessStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { getSpaCocClient } from '../../api/cocClient';
import { setChatResolved } from '../../api/chatUpdates';
import { UnreadableServers, splitServerNames } from './ArtifactsView';
import { ThreadStateBadge } from './ThreadStateDot';
import { getRepoGroup, listSandboxThreads, updateProjectThreads, type ProjectThreadsState } from '../../repos/repoGroupService';
import { notPushedLine, panelThreads, sandboxChatState, sandboxThreadState, threadStatusLine } from './ProjectView';
import { ThreadPrList } from './ThreadPrChip';
import type { ThreadItem } from './ThreadList';
import { isLocalSandboxChat, remoteChatNote } from './RemoteProjectChats';
import { chatHash, chatTitle, isThreadResolved, remoteChatHash, summaryStageInput, threadState, timeAgo, type ProcessSummaryLike, type ShellProject, type ThreadState } from './projectsModel';
import { backgroundRefreshPaused } from '../../shared/backgroundRefresh';
import { serverChangesLive, subscribeServerChanges } from '../../api/serverChanges';

export const INBOX_REFRESH_MS = 10000;
/** Safety re-read while this server signals chat and sandbox changes. */
export const INBOX_SIGNALLED_REFRESH_MS = 30_000;
/** Least time between two signalled re-reads. */
export const INBOX_SIGNAL_GAP_MS = 3_000;
export const INBOX_LIMIT = 200;
const FAILED_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Statuses read on their own, so a long-running chat is never pushed off the recent page. */
const WORKING_STATUSES: AIProcessStatus[] = ['running', 'queued', 'cancelling'];

export interface InboxItem {
    /** Row key, unique across the Inbox. */
    key: string;
    title: string;
    state: ThreadState;
    activityAt?: string;
    /**
     * The row's latest-message line, as the project's Threads panel shows it:
     * a running thread's live status, else its latest reply (a finished
     * thread's final answer). Empty when there is none.
     */
    preview: string;
    /** Pull requests the thread opened, with their last known state (sandbox threads). */
    pullRequests?: ThreadItem['pullRequests'];
    /** A finished thread whose commits are on no remote branch: listed under "Not pushed yet", not as needing you. */
    notPushed?: boolean;
    /** Set while GitHub refused the thread's push: where to fix it (Settings > Accounts of the server that runs it). */
    fixLink?: ThreadItem['fixLink'];
    /** A chat on this server. */
    summary?: ProcessSummaryLike;
    /** A thread in one of a local project's sandboxes, on this computer or a remote server. */
    sandbox?: InboxSandboxThread;
}

export interface InboxSandboxThread {
    project: ShellProject;
    /** The project's thread id (`sandbox:<link>` or `sandbox:<link>:<process>`), as its Threads panel keys it. */
    threadId: string;
    linkId: string;
    /** Another chat in the link's sandbox; absent for the linked chat itself. */
    processId?: string;
    /** Where it runs, or why it can't be reached right now. */
    where: string;
}

/** One local project's sandbox threads, and its Resolve marks when they matter. */
export interface ProjectSandboxThreads {
    project: ShellProject;
    links: readonly SandboxThread[];
    threads?: ProjectThreadsState;
}

const ORDER: Partial<Record<ThreadState, number>> = { 'needs-you': 0, failed: 1, working: 3, queued: 4, limited: 5 };
/** Where the "Not pushed yet" group sits: after the failed ones. */
const NOT_PUSHED_ORDER = 2;
const rank = (item: InboxItem): number => item.notPushed ? NOT_PUSHED_ORDER : ORDER[item.state]!;

function inInbox(item: InboxItem, now: number): boolean {
    if (item.notPushed) return true;
    if (item.state === 'failed') return now - Date.parse(item.activityAt ?? '') < FAILED_WINDOW_MS;
    return ORDER[item.state] !== undefined;
}

/** Where a sandbox thread runs, as its Inbox row's second line says it. */
export function sandboxWhere(link: SandboxThread): string {
    return remoteChatNote(link) ?? `Sandbox on ${isLocalSandboxChat(link) ? 'this computer' : link.serverLabel || link.serverId}`;
}

/**
 * Inbox rows: needs-you first, then failed (last day), working, queued; newest
 * activity first within each. `summaries` may repeat a chat (two pages merged).
 * `projects` are local projects' sandbox listings: their threads use the
 * project's own states and Resolve marks, the same as its Threads panel.
 */
export function buildInbox(summaries: readonly ProcessSummaryLike[], now = Date.now(), projects: readonly ProjectSandboxThreads[] = []): InboxItem[] {
    const listedHere = new Set(projects.flatMap(p => p.links.filter(isLocalSandboxChat).map(link => link.workspaceId)));
    const items: InboxItem[] = [];
    const seen = new Set<string>();
    for (const summary of summaries) {
        if (seen.has(summary.id)) continue;
        seen.add(summary.id);
        if (summary.archived || listedHere.has(summary.workspaceId ?? '') || isThreadResolved(summaryStageInput(summary))) continue;
        items.push({ key: summary.id, title: chatTitle(summary), state: threadState(summary), activityAt: summary.activityAt ?? summary.startTime, preview: threadStatusLine(summary), summary });
    }
    for (const { project, links, threads } of projects) {
        const byId = new Map(links.map(link => [link.id, link]));
        for (const thread of panelThreads([], { kind: 'project', project }, null, { sandbox: links, threads })) {
            const link = thread.linkId ? byId.get(thread.linkId) : undefined;
            if (thread.resolved || !link) continue;
            const where = sandboxWhere(link);
            items.push({
                key: `${project.selectionId}|${thread.id}`,
                title: thread.title,
                state: thread.state,
                activityAt: thread.activityAt,
                // A note such as "Sandbox closed" is already the row's where line.
                preview: thread.subtitle === where ? '' : thread.subtitle,
                ...(thread.pullRequests?.length ? { pullRequests: thread.pullRequests } : {}),
                ...(!thread.processId && notPushedLine(link) ? { notPushed: true } : {}),
                ...(thread.fixLink ? { fixLink: thread.fixLink } : {}),
                sandbox: { project, threadId: thread.id, linkId: link.id, ...(thread.processId ? { processId: thread.processId } : {}), where },
            });
        }
    }
    return items
        .filter(item => inInbox(item, now))
        .sort((a, b) => (rank(a) - rank(b)) || Date.parse(b.activityAt ?? '') - Date.parse(a.activityAt ?? ''));
}

/**
 * Each project's newest sandbox thread activity, finished and resolved threads
 * included (the Inbox keeps only rows that need a look). A Resolve mark is not
 * activity: only the thread's own times count.
 */
export function sandboxActivity(projects: readonly ProjectSandboxThreads[]): Map<string, string> {
    const out = new Map<string, string>();
    for (const { project, links, threads } of projects) {
        let newest = 0;
        for (const thread of panelThreads([], { kind: 'project', project }, null, { sandbox: links, threads })) {
            const t = Date.parse(thread.activityAt ?? '');
            if (Number.isFinite(t) && t > newest) newest = t;
        }
        if (newest > 0) out.set(project.selectionId, new Date(newest).toISOString());
    }
    return out;
}

/** Whether any of a project's sandbox threads failed: only then do its Resolve marks change the Inbox. */
function hasFailedThread(links: readonly SandboxThread[]): boolean {
    return links.some(link => sandboxThreadState(link) === 'failed'
        || link.sandboxChats.some(chat => sandboxChatState(chat.status, chat.pendingQuestions) === 'failed'));
}

/** One local project's sandbox threads, from this server (which asks each sandbox's server). */
export async function loadProjectSandboxThreads(project: ShellProject): Promise<ProjectSandboxThreads> {
    const links = await listSandboxThreads(project.workspaceId);
    if (!hasFailedThread(links)) return { project, links };
    const threads = await getRepoGroup(project.workspaceId)
        .then(details => ({ adoptedAt: details.adoptedAt, threadMarks: details.threadMarks }))
        .catch(() => undefined);
    return threads ? { project, links, threads } : { project, links };
}

/**
 * The Inbox, refreshed while the page is visible and at once when `active`
 * turns on (the Inbox is opened). A project whose listing fails keeps its last
 * good one, so its rows don't flip to bare sandbox rows on a slow read.
 */
export interface InboxReadState {
    /** `loading` until the first read ends; `failed` while the recent-threads read fails and nothing was read yet. */
    status: 'loading' | 'ready' | 'failed';
    retry: () => void;
    /** Newest sandbox thread activity per project selection id, from the last read. */
    activity?: ReadonlyMap<string, string>;
    /** The projects (`inboxProjectsKey`) the read that ended covered; compare with the current list before trusting `activity`. */
    covered?: string;
    /** The last read's sandbox thread listings, one per project (the sidebar's pinned sandbox threads come from them). */
    sandboxes?: readonly ProjectSandboxThreads[];
}

export function useInbox(projects: readonly ShellProject[] = [], active = false, onState?: (state: InboxReadState) => void): InboxItem[] {
    const [items, setItems] = useState<InboxItem[]>([]);
    const [status, setStatus] = useState<InboxReadState['status']>('loading');
    const [activity, setActivity] = useState<ReadonlyMap<string, string> | undefined>(undefined);
    const [covered, setCovered] = useState<string | undefined>(undefined);
    const [sandboxes, setSandboxes] = useState<readonly ProjectSandboxThreads[] | undefined>(undefined);
    const reloadRef = useRef<() => void>(() => {});
    const retry = useCallback(() => reloadRef.current(), []);
    const onStateRef = useRef(onState);
    onStateRef.current = onState;
    useEffect(() => { onStateRef.current?.({ status, retry, activity, covered, sandboxes }); }, [status, retry, activity, covered, sandboxes]);
    const owners = useMemo(() => inboxProjects(projects), [projects]);
    const ownersKey = inboxProjectsKey(projects);
    const ownersRef = useRef(owners);
    ownersRef.current = owners;
    const lastGood = useRef(new Map<string, ProjectSandboxThreads>());
    useEffect(() => {
        let live = true;
        let pending = false;
        let loadedAt = 0;
        const load = async () => {
            if (pending) return;
            pending = true;
            loadedAt = Date.now();
            try {
                const processes = chatReads(getSpaCocClient());
                const current = ownersRef.current;
                const [recent, working, sandboxes] = await Promise.all([
                    processes.summaries({ limit: INBOX_LIMIT }),
                    processes.summaries({ status: WORKING_STATUSES, limit: INBOX_LIMIT }).catch(() => null),
                    Promise.all(current.map(project => loadProjectSandboxThreads(project)
                        .then(found => { lastGood.current.set(project.selectionId, found); return found; })
                        .catch(() => {
                            const kept = lastGood.current.get(project.selectionId);
                            return kept ? { ...kept, project } : null;
                        }))),
                ]);
                if (!live) return;
                const summaries = [...(working?.summaries ?? []), ...recent.summaries] as unknown as ProcessSummaryLike[];
                const listed = sandboxes.filter((s): s is ProjectSandboxThreads => s !== null);
                setItems(buildInbox(summaries, Date.now(), listed));
                setActivity(sandboxActivity(listed));
                setSandboxes(listed);
                setCovered(inboxProjectsKey(current));
                setStatus('ready');
            } catch {
                // Keep the last good list; with none, say the read failed.
                if (live) {
                    setStatus(prev => (prev === 'ready' ? prev : 'failed'));
                    setCovered(inboxProjectsKey(ownersRef.current));
                }
            } finally {
                pending = false;
            }
        };
        reloadRef.current = () => { void load(); };
        void load();
        const client = getSpaCocClient();
        let trailing: number | undefined;
        const onSignal = () => {
            if (backgroundRefreshPaused() || trailing !== undefined) return;
            trailing = window.setTimeout(() => {
                trailing = undefined;
                if (live) void load();
            }, Math.max(0, loadedAt + INBOX_SIGNAL_GAP_MS - Date.now()));
        };
        const unsubscribe = [subscribeServerChanges(client, 'chats', onSignal), subscribeServerChanges(client, 'sandboxes', onSignal)];
        const timer = window.setInterval(() => {
            if (backgroundRefreshPaused()) return;
            if (serverChangesLive(client) && Date.now() - loadedAt < INBOX_SIGNALLED_REFRESH_MS) return;
            void load();
        }, INBOX_REFRESH_MS);
        return () => {
            live = false;
            window.clearInterval(timer);
            window.clearTimeout(trailing);
            for (const stop of unsubscribe) stop();
        };
    }, [ownersKey, active]);
    return items;
}

const SANDBOX_WORKSPACE_PREFIX = 'sandbox-';

/**
 * Where an Inbox row for a chat in one of this computer's sandboxes opens. The
 * chat's own workspace (`sandbox-<id>`) is not a project, so it opens as a
 * sandbox thread of the project that started it: the local project whose
 * sandbox chat links name that workspace. Links outlive the sandbox and need no
 * sandbox hosting. Null when no project links it.
 */
export async function resolveSandboxInboxHref(summary: ProcessSummaryLike, projects: readonly ShellProject[]): Promise<string | null> {
    const workspaceId = summary.workspaceId ?? '';
    if (!workspaceId.startsWith(SANDBOX_WORKSPACE_PREFIX)) return null;
    const sandboxId = workspaceId.slice(SANDBOX_WORKSPACE_PREFIX.length);
    const found = await Promise.all(inboxProjects(projects).map(async project => {
        try {
            const link = (await listSandboxThreads(project.workspaceId))
                .find(chat => chat.workspaceId === workspaceId || chat.sandboxId === sandboxId);
            return link ? remoteChatHash(project.selectionId, link.id, link.chatId === summary.id ? undefined : summary.id) : null;
        } catch {
            return null;
        }
    }));
    return found.find((href): href is string => !!href) ?? null;
}

/** Mark an Inbox row resolved where its owner keeps the mark: the chat's server, or the project's thread marks. */
function resolveItem(item: InboxItem): Promise<unknown> {
    if (item.sandbox) {
        const { project, threadId } = item.sandbox;
        return updateProjectThreads(project.workspaceId, { threadId, resolved: true }, project.baseUrl);
    }
    return setChatResolved(item.summary!.id, true);
}

export function InboxView({ items, projects, read, unreachable = [], unreadable = [] }: {
    items: InboxItem[];
    projects: ShellProject[];
    read?: InboxReadState;
    /** Servers the registry reports offline. */
    unreachable?: readonly string[];
    /** Online servers whose threads could not be read. */
    unreadable?: readonly string[];
}) {
    const split = useMemo(() => splitServerNames(unreachable, unreadable), [unreachable, unreadable]);
    const names = useMemo(() => new Map(projects.filter(p => !p.baseUrl).map(p => [p.workspaceId, p.name])), [projects]);
    // Rows resolved here leave at once; the next refresh drops them for good.
    const [resolved, setResolved] = useState<ReadonlySet<string>>(() => new Set());
    // Sandbox chats no project links to: they can only be resolved.
    const [untraceable, setUntraceable] = useState<ReadonlySet<string>>(() => new Set());
    const resolve = (item: InboxItem) => {
        setResolved(prev => new Set(prev).add(item.key));
        resolveItem(item).catch(() => {
            setResolved(prev => { const next = new Set(prev); next.delete(item.key); return next; });
        });
    };
    const visible = items.filter(item => !resolved.has(item.key));
    return (
        <div className="h-full overflow-y-auto" data-testid="projects-inbox-view">
            <div className="mx-auto flex max-w-[860px] flex-col gap-3 px-4 py-4 md:px-7 md:py-6">
                <div>
                    <h1 className="m-0 max-md:sr-only text-[22px] font-bold">Inbox</h1>
                    <p className="m-0 text-[13px] text-[#616161] dark:text-[#a0a0a0]">Threads that need you, failed in the last day, are working now, or finished with commits not pushed, across every project on this computer, wherever its sandboxes run.</p>
                </div>
                <UnreadableServers servers={split.failed} offline={split.offline} />
                {visible.length === 0 && read?.status === 'failed' && (
                    <div role="alert" data-testid="projects-inbox-error" className="flex items-center gap-2 text-[13px] text-[#616161]">
                        <span>Could not load your threads.</span>
                        <button type="button" onClick={read.retry} className="rounded border border-[#c8c8c8] px-2 py-0.5 text-[12px] hover:bg-[#f0f0f0] dark:border-[#3c3c3c] dark:hover:bg-[#2a2a2a]">Try again</button>
                    </div>
                )}
                {visible.length === 0 && read?.status === 'loading' && <div role="status" className="text-[13px] text-[#616161]">Loading…</div>}
                {visible.length === 0 && (!read || read.status === 'ready') && <div className="text-[13px] text-[#616161]">Nothing needs you right now.</div>}
                {visible.map((item, index) => {
                    const { summary, sandbox: thread, state } = item;
                    const workspaceId = summary?.workspaceId ?? '';
                    // A chat in a sandbox here that no local project lists.
                    const loose = !thread && workspaceId.startsWith(SANDBOX_WORKSPACE_PREFIX);
                    const lost = untraceable.has(item.key);
                    const href = thread
                        ? remoteChatHash(thread.project.selectionId, thread.linkId, thread.processId)
                        : chatHash(workspaceId, summary!.id);
                    const owner = thread ? thread.project.name : names.get(workspaceId) ?? (loose ? 'Sandbox' : workspaceId);
                    const ago = timeAgo(item.activityAt);
                    const prs = (item.pullRequests ?? []).map(pr => ({ key: pr.url, ref: { url: pr.url, name: pr.name, state: pr.state } }));
                    return (
                        <Fragment key={item.key}>
                        {item.notPushed && !visible[index - 1]?.notPushed && <h2 data-testid="projects-inbox-not-pushed" className="m-0 mt-1 text-[13px] font-semibold text-[#616161] dark:text-[#a0a0a0]">Not pushed yet</h2>}
                        <div data-testid="projects-inbox-row"
                            className="group relative rounded-xl border border-[#e0e0e0] text-[13px] text-[#1e1e1e] hover:border-[#a0a0a0] dark:border-[#3c3c3c] dark:text-[#cccccc]">
                            <a href={href} data-testid="projects-inbox-item"
                                onClick={loose ? event => {
                                    event.preventDefault();
                                    void resolveSandboxInboxHref(summary!, projects).then(found => {
                                        if (found) window.location.hash = found;
                                        else setUntraceable(prev => new Set(prev).add(item.key));
                                    });
                                } : undefined}
                                className={`flex items-start gap-3 px-3 pt-3 text-inherit no-underline sm:px-4 ${prs.length || item.fixLink ? 'pb-1.5' : 'pb-3'}`}>
                                {/* A fixed badge column from sm up lines the titles up; phones keep the width for the title. */}
                                <span className="mt-px flex-none sm:w-[80px]"><ThreadStateBadge state={state} /></span>
                                <span className="flex min-w-0 flex-1 flex-col gap-px">
                                    <span className="flex min-w-0 items-baseline gap-2">
                                        <span className="min-w-0 flex-1 truncate font-semibold">{item.title}</span>
                                        {ago && (
                                            <span data-testid="projects-inbox-time" title={item.activityAt ? new Date(item.activityAt).toLocaleString() : undefined}
                                                className={`flex-none text-[11px] text-[#8a8a8a] ${lost ? 'invisible' : 'group-hover:invisible group-focus-within:invisible'}`}>{ago}</span>
                                        )}
                                    </span>
                                    {item.preview && <span data-testid="projects-inbox-preview" className="truncate text-[12.5px] text-[#424242] dark:text-[#bdbdbd]">{item.preview}</span>}
                                    <span className="truncate text-[12px] text-[#616161] dark:text-[#a0a0a0]">
                                        <span data-testid="projects-inbox-owner">{owner}</span>
                                        {thread && <span data-testid="projects-inbox-where" className="text-[#8a8a8a] dark:text-[#858585]"> · {thread.where}</span>}
                                    </span>
                                    {lost && <span className="text-[12px] text-[#a1260d] dark:text-[#f48771]" data-testid="projects-inbox-untraceable">This sandbox's project can't be found, so the thread can't be opened. Resolve it to clear it.</span>}
                                </span>
                            </a>
                            {item.fixLink && (
                                <div className="pb-2.5 pl-3 pr-3 sm:pl-4 sm:pr-4">
                                    <a href={item.fixLink.href} data-testid="projects-inbox-fix-link"
                                        className="text-[12px] text-[#0066b8] underline hover:text-[#005a9e] dark:text-[#4fc1ff]">{item.fixLink.label}</a>
                                </div>
                            )}
                            {prs.length > 0 && (
                                <div data-testid="projects-inbox-prs" className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 pb-2.5 pl-3 pr-3 sm:pl-4 sm:pr-4">
                                    <ThreadPrList prs={prs} />
                                </div>
                            )}
                            <button type="button" onClick={() => resolve(item)} data-testid="projects-inbox-resolve"
                                aria-label={`Resolve ${item.title}`}
                                className={`absolute right-2.5 top-2 rounded-md border border-[#e0e0e0] bg-white px-2 py-0.5 text-[12px] text-[#1e1e1e] hover:border-[#a0a0a0] focus:opacity-100 dark:border-[#3c3c3c] dark:bg-[#1e1e1e] dark:text-[#cccccc] ${lost ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}>
                                Resolve
                            </button>
                        </div>
                        </Fragment>
                    );
                })}
            </div>
        </div>
    );
}
