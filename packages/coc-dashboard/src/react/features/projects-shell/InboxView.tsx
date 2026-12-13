/**
 * Inbox — threads on this machine that need you (an unanswered question) or
 * failed in the last day, plus what is working now, across every project.
 */

import { useEffect, useMemo, useState } from 'react';
import { getSpaCocClient } from '../../api/cocClient';
import { setChatResolved } from '../../api/chatUpdates';
import { ThreadStateBadge } from './ThreadStateDot';
import { listRemoteProjectChats } from '../../repos/repoGroupService';
import { chatHash, chatTitle, isThreadResolved, remoteChatHash, summaryStageInput, threadState, type ProcessSummaryLike, type ShellProject, type ThreadState } from './projectsModel';

export const INBOX_REFRESH_MS = 10000;
const FAILED_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface InboxItem {
    summary: ProcessSummaryLike;
    state: ThreadState;
}

/** Inbox rows from a cross-project summary page: needs-you first, then failed (last day), then working. */
export function buildInbox(summaries: readonly ProcessSummaryLike[], now = Date.now()): InboxItem[] {
    const order: Partial<Record<ThreadState, number>> = { 'needs-you': 0, failed: 1, working: 2 };
    return summaries
        .filter(s => !s.archived && !isThreadResolved(summaryStageInput(s)))
        .map(summary => ({ summary, state: threadState(summary) }))
        .filter(item => item.state === 'needs-you' || item.state === 'working'
            || (item.state === 'failed' && now - Date.parse(item.summary.activityAt ?? item.summary.startTime ?? '') < FAILED_WINDOW_MS))
        .sort((a, b) => (order[a.state]! - order[b.state]!)
            || Date.parse(b.summary.activityAt ?? '') - Date.parse(a.summary.activityAt ?? ''));
}

export function useInbox(): InboxItem[] {
    const [items, setItems] = useState<InboxItem[]>([]);
    useEffect(() => {
        let live = true;
        const load = () => getSpaCocClient().processes.summaries({ limit: 200 })
            .then(page => { if (live) setItems(buildInbox(page.summaries as unknown as ProcessSummaryLike[])); })
            .catch(() => { /* keep the last good list */ });
        void load();
        const timer = window.setInterval(() => { if (document.visibilityState !== 'hidden') void load(); }, INBOX_REFRESH_MS);
        return () => { live = false; window.clearInterval(timer); };
    }, []);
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
    const candidates = projects.filter(p => !p.baseUrl && p.kind === 'group');
    const found = await Promise.all(candidates.map(async project => {
        try {
            const link = (await listRemoteProjectChats(project.workspaceId))
                .find(chat => chat.workspaceId === workspaceId || chat.sandboxId === sandboxId);
            return link ? remoteChatHash(project.selectionId, link.id, link.processId === summary.id ? undefined : summary.id) : null;
        } catch {
            return null;
        }
    }));
    return found.find((href): href is string => !!href) ?? null;
}

export function InboxView({ items, projects }: { items: InboxItem[]; projects: ShellProject[] }) {
    const names = useMemo(() => new Map(projects.map(p => [p.workspaceId, p.name])), [projects]);
    // Rows resolved here leave at once; the next refresh drops them for good.
    const [resolved, setResolved] = useState<ReadonlySet<string>>(() => new Set());
    // Sandbox chats no project links to: they can only be resolved.
    const [untraceable, setUntraceable] = useState<ReadonlySet<string>>(() => new Set());
    const resolve = (id: string) => {
        setResolved(prev => new Set(prev).add(id));
        setChatResolved(id, true).catch(() => {
            setResolved(prev => { const next = new Set(prev); next.delete(id); return next; });
        });
    };
    const visible = items.filter(item => !resolved.has(item.summary.id));
    return (
        <div className="h-full overflow-y-auto" data-testid="projects-inbox-view">
            <div className="mx-auto flex max-w-[860px] flex-col gap-3 px-4 py-4 md:px-7 md:py-6">
                <div>
                    <h1 className="m-0 text-[22px] font-bold">Inbox</h1>
                    <p className="m-0 text-[13px] text-[#616161] dark:text-[#a0a0a0]">Threads that need you, failed today, or are working now, across every project on this machine.</p>
                </div>
                {visible.length === 0 && <div className="text-[13px] text-[#616161]">Nothing needs you right now.</div>}
                {visible.map(({ summary, state }) => {
                    const workspaceId = summary.workspaceId ?? '';
                    const sandbox = workspaceId.startsWith(SANDBOX_WORKSPACE_PREFIX);
                    const lost = untraceable.has(summary.id);
                    return (
                        <div key={summary.id} className="group relative" data-testid="projects-inbox-row">
                            <a href={chatHash(workspaceId, summary.id)} data-testid="projects-inbox-item"
                                onClick={sandbox ? event => {
                                    event.preventDefault();
                                    void resolveSandboxInboxHref(summary, projects).then(href => {
                                        if (href) window.location.hash = href;
                                        else setUntraceable(prev => new Set(prev).add(summary.id));
                                    });
                                } : undefined}
                                className="flex items-center gap-3 rounded-xl border border-[#e0e0e0] px-4 py-3 pr-24 text-[13px] text-[#1e1e1e] no-underline hover:border-[#a0a0a0] dark:border-[#3c3c3c] dark:text-[#cccccc]">
                                <ThreadStateBadge state={state} />
                                <span className="flex min-w-0 flex-1 flex-col">
                                    <span className="truncate font-semibold">{chatTitle(summary)}</span>
                                    <span className="truncate text-[12px] text-[#616161] dark:text-[#a0a0a0]">{names.get(workspaceId) ?? (sandbox ? 'Sandbox' : workspaceId)}</span>
                                    {lost && <span className="text-[12px] text-[#a1260d] dark:text-[#f48771]" data-testid="projects-inbox-untraceable">This sandbox's project can't be found, so the thread can't be opened. Resolve it to clear it.</span>}
                                </span>
                            </a>
                            <button type="button" onClick={() => resolve(summary.id)} data-testid="projects-inbox-resolve"
                                aria-label={`Resolve ${chatTitle(summary)}`}
                                className={`absolute right-3 top-1/2 -translate-y-1/2 rounded-md border border-[#e0e0e0] bg-white px-2 py-1 text-[12px] text-[#1e1e1e] hover:border-[#a0a0a0] focus:opacity-100 dark:border-[#3c3c3c] dark:bg-[#1e1e1e] dark:text-[#cccccc] ${lost ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}>
                                Resolve
                            </button>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}
