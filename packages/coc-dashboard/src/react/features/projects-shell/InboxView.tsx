/**
 * Inbox — threads on this machine that need you (an unanswered question) or
 * failed in the last day, plus what is working now, across every project.
 */

import { useEffect, useMemo, useState } from 'react';
import { getSpaCocClient } from '../../api/cocClient';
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
 * Where an Inbox row opens. A chat in one of this computer's sandboxes has no
 * project of its own (`sandbox-<id>`), so it opens as a sandbox thread of the
 * project that started the sandbox: the sandbox's origin project, then that
 * project's link to it. Anything that can't be traced keeps the plain link.
 */
export async function resolveInboxHref(summary: ProcessSummaryLike, projects: readonly ShellProject[]): Promise<string> {
    const workspaceId = summary.workspaceId ?? '';
    const fallback = chatHash(workspaceId, summary.id);
    if (!workspaceId.startsWith(SANDBOX_WORKSPACE_PREFIX)) return fallback;
    const sandboxId = workspaceId.slice(SANDBOX_WORKSPACE_PREFIX.length);
    try {
        const sandbox = await getSpaCocClient().request<{ origin?: { project?: string } }>(`/sandboxes/${encodeURIComponent(sandboxId)}`);
        const project = projects.find(p => !p.baseUrl && p.workspaceId === sandbox.origin?.project);
        if (!project) return fallback;
        const link = (await listRemoteProjectChats(project.workspaceId)).find(chat => chat.sandboxId === sandboxId);
        if (!link) return fallback;
        return remoteChatHash(project.selectionId, link.id, link.processId === summary.id ? undefined : summary.id);
    } catch {
        return fallback;
    }
}

export function InboxView({ items, projects }: { items: InboxItem[]; projects: ShellProject[] }) {
    const names = useMemo(() => new Map(projects.map(p => [p.workspaceId, p.name])), [projects]);
    return (
        <div className="h-full overflow-y-auto" data-testid="projects-inbox-view">
            <div className="mx-auto flex max-w-[860px] flex-col gap-3 px-4 py-4 md:px-7 md:py-6">
                <div>
                    <h1 className="m-0 text-[22px] font-bold">Inbox</h1>
                    <p className="m-0 text-[13px] text-[#616161] dark:text-[#a0a0a0]">Threads that need you, failed today, or are working now, across every project on this machine.</p>
                </div>
                {items.length === 0 && <div className="text-[13px] text-[#616161]">Nothing needs you right now.</div>}
                {items.map(({ summary, state }) => {
                    const workspaceId = summary.workspaceId ?? '';
                    return (
                        <a key={summary.id} href={chatHash(workspaceId, summary.id)} data-testid="projects-inbox-item"
                            onClick={workspaceId.startsWith(SANDBOX_WORKSPACE_PREFIX) ? event => {
                                event.preventDefault();
                                void resolveInboxHref(summary, projects).then(href => { window.location.hash = href; });
                            } : undefined}
                            className="flex items-center gap-3 rounded-xl border border-[#e0e0e0] px-4 py-3 text-[13px] text-[#1e1e1e] no-underline hover:border-[#a0a0a0] dark:border-[#3c3c3c] dark:text-[#cccccc]">
                            <ThreadStateBadge state={state} />
                            <span className="flex min-w-0 flex-1 flex-col">
                                <span className="truncate font-semibold">{chatTitle(summary)}</span>
                                <span className="truncate text-[12px] text-[#616161] dark:text-[#a0a0a0]">{names.get(workspaceId) ?? workspaceId}</span>
                            </span>
                        </a>
                    );
                })}
            </div>
        </div>
    );
}
