/**
 * `project_threads` — a project orchestrator's read-only view of its threads.
 *
 * Lists what the project's Threads tab lists: every chat the project owns
 * (started by the orchestrator, by the user, or by another thread, and chats
 * moved in from member repos), except the orchestrator itself, and the
 * project's sandbox chats with the chats they started. Each row says whether
 * it is resolved; open threads come in full, resolved ones as a count unless
 * asked for (paged). Archived chats (see `resolved-thread-archiver.ts`) are
 * left out of the list and only counted. Offered only on orchestrator turns.
 */

import { defineTool, type Tool } from '@plusplusoneplusplus/coc-agent-sdk';
import type { ProcessIndexEntry, ProcessStore } from '@plusplusoneplusplus/forge';
import type { RemoteProjectChat } from '@plusplusoneplusplus/coc-client';

export const PROJECT_THREADS_TOOL_NAME = 'project_threads';

/** Server-bound project thread capability (sandbox-backed threads). */
export interface ProjectThreadsCapability {
    /**
     * Start a thread in a fresh project sandbox. Resolves `undefined` when the
     * project runs its chats in the project folder instead.
     */
    start(input: {
        projectId: string;
        /** Orchestrator chat starting the thread; absent for outside MCP clients. */
        parentProcessId?: string;
        content: string;
        mode: 'ask' | 'autopilot';
        provider?: string;
        model?: string;
        reasoningEffort?: string;
        effortTier?: string;
        title?: string;
        /** Repo URLs instead of the project's members. */
        repos?: Array<{ url: string; baseRef?: string; readOnly?: boolean }>;
        /** `local` or a remote server id instead of the project's "Run chats on". */
        serverId?: string;
    }): Promise<RemoteProjectChat | undefined>;
    /** The project's sandbox chats, newest first. */
    list(projectId: string): Promise<RemoteProjectChat[]>;
}

export interface ProjectThreadRow {
    title: string;
    /** Set once the thread's chat exists; use it with `get_conversation` / `send_message`. */
    processId?: string;
    /** Sandbox thread link id. */
    threadId?: string;
    /** The chat that started this one, when another chat did. */
    startedBy?: string;
    where: 'project folder' | 'sandbox';
    status: string;
    resolved: boolean;
    pullRequests?: RemoteProjectChat['pullRequests'];
    error?: string;
}

/** The project's Projects-look bookkeeping: when it was adopted and per-thread Resolve / Reopen marks. */
export interface ProjectThreadMarks {
    adoptedAt?: string;
    threadMarks?: Record<string, { resolved: boolean; at: string }>;
}

export interface ProjectThreadsDeps {
    projectId: string;
    orchestratorProcessId: string;
    store: ProcessStore;
    threads: Pick<ProjectThreadsCapability, 'list'>;
    /** The project's adoptedAt and thread marks; absent counts only explicit Resolve marks. */
    readMarks?: () => ProjectThreadMarks | undefined;
}

export interface ProjectThreadsArgs {
    include_resolved?: boolean;
    offset?: number;
    limit?: number;
}

export interface ProjectThreadsResult {
    threads: ProjectThreadRow[];
    resolvedCount: number;
    /** Archived project chats, left out of `threads` and `resolved`. */
    archivedCount?: number;
    /** Resolved threads, newest first, when `include_resolved` is set. */
    resolved?: ProjectThreadRow[];
    nextOffset?: number;
}

const DEFAULT_RESOLVED_PAGE = 50;
const MAX_RESOLVED_PAGE = 200;

export function createProjectThreadsTool(deps: ProjectThreadsDeps): Tool<ProjectThreadsArgs> {
    return defineTool<ProjectThreadsArgs>(PROJECT_THREADS_TOOL_NAME, {
        description: 'List this project\'s threads, the same list as its Threads tab: every chat in the project (whoever started it) and its sandbox threads, '
            + 'with state, resolved flag, processId, who started it and pull requests. Open threads are listed in full; resolved ones are counted, '
            + 'and listed newest first when include_resolved is true (paged with offset/limit). Archived threads are only counted (archivedCount); '
            + 'find them with search_conversations include_archived and read them with get_conversation. Read-only.',
        parameters: {
            type: 'object',
            properties: {
                include_resolved: { type: 'boolean', description: 'Also list resolved threads (paged).' },
                offset: { type: 'number', description: `Resolved threads to skip (default 0).` },
                limit: { type: 'number', description: `Resolved threads to return (default ${DEFAULT_RESOLVED_PAGE}, max ${MAX_RESOLVED_PAGE}).` },
            },
        },
        handler: async (args): Promise<ProjectThreadsResult | { error: string }> => {
            try {
                const rows = await listProjectThreads(deps);
                const open = rows.filter(row => !row.resolved);
                const resolved = rows.filter(row => row.resolved);
                const result: ProjectThreadsResult = { threads: open, resolvedCount: resolved.length };
                const archivedCount = await countArchivedChats(deps);
                if (archivedCount) result.archivedCount = archivedCount;
                if (args?.include_resolved) {
                    const offset = Math.max(0, Math.floor(args.offset ?? 0));
                    const limit = Math.min(MAX_RESOLVED_PAGE, Math.max(1, Math.floor(args.limit ?? DEFAULT_RESOLVED_PAGE)));
                    result.resolved = resolved.slice(offset, offset + limit);
                    if (offset + limit < resolved.length) result.nextOffset = offset + limit;
                }
                return result;
            } catch (err) {
                return { error: err instanceof Error ? err.message : String(err) };
            }
        },
    });
}

/**
 * Same rule as the Threads tab's Resolved stage: cancelled, or finished (done
 * or failed) with no activity after its cutoff, which is its own Resolve mark
 * (none after a Reopen), else the project's adoptedAt.
 */
export function isResolvedThread(
    state: { status: string; activityAt?: string; mark?: { resolved: boolean; at: string } },
    adoptedAt?: string,
): boolean {
    if (state.status === 'cancelled') return true;
    if (state.status !== 'completed' && state.status !== 'failed') return false;
    const cutoff = state.mark ? (state.mark.resolved ? state.mark.at : undefined) : adoptedAt;
    if (!cutoff) return false;
    const activity = Date.parse(state.activityAt ?? '');
    return !Number.isFinite(activity) || activity <= Date.parse(cutoff);
}

function chatTitle(entry: Pick<ProcessIndexEntry, 'customTitle' | 'title' | 'promptPreview' | 'id'>): string {
    return entry.customTitle || entry.title || entry.promptPreview || entry.id;
}

async function projectChats(deps: ProjectThreadsDeps): Promise<ProcessIndexEntry[]> {
    if (deps.store.getProcessSummaries) {
        return (await deps.store.getProcessSummaries({ workspaceId: deps.projectId, archived: false })).entries;
    }
    // Stores without summaries: the orchestrator's own threads only.
    const procs = (await deps.store.getAllProcesses({ parentProcessId: deps.orchestratorProcessId, limit: 200 }))
        .filter(proc => !proc.archived);
    return procs.map(proc => ({
        id: proc.id,
        workspaceId: deps.projectId,
        status: proc.status,
        type: proc.type ?? 'chat',
        startTime: proc.startTime.toISOString(),
        promptPreview: proc.promptPreview,
        parentProcessId: proc.parentProcessId,
        customTitle: proc.customTitle,
        title: proc.title,
    }));
}

/**
 * The project's archived chats: all minus unarchived, two index-only counts
 * that never visit archived rows (0 when the store cannot count).
 */
async function countArchivedChats(deps: ProjectThreadsDeps): Promise<number> {
    const summaries = deps.store.getProcessSummaries?.bind(deps.store);
    if (!summaries) return 0;
    const [all, live] = await Promise.all([
        summaries({ workspaceId: deps.projectId, limit: 0 }),
        summaries({ workspaceId: deps.projectId, archived: false, limit: 0 }),
    ]);
    return Math.max(0, all.total - live.total);
}

export async function listProjectThreads(deps: ProjectThreadsDeps): Promise<ProjectThreadRow[]> {
    const marks = deps.readMarks?.() ?? {};
    const rows: ProjectThreadRow[] = [];
    const chats = (await projectChats(deps)).filter(entry => entry.id !== deps.orchestratorProcessId);
    const titles = new Map(chats.map(entry => [entry.id, chatTitle(entry)]));
    for (const entry of chats) {
        const parent = entry.parentProcessId;
        const startedBy = !parent ? undefined
            : parent === deps.orchestratorProcessId ? 'the orchestrator'
                : titles.get(parent) ?? parent;
        const activityAt = entry.activityAt ?? entry.lastEventAt ?? entry.endTime ?? entry.startTime;
        rows.push({
            title: chatTitle(entry),
            processId: entry.id,
            ...(startedBy ? { startedBy } : {}),
            where: 'project folder',
            status: (entry.pendingAskUserCount ?? 0) > 0 ? 'waiting for the user' : entry.status,
            resolved: isResolvedThread({ status: entry.status, activityAt, mark: entry.resolution ?? marks.threadMarks?.[entry.id] }, marks.adoptedAt),
        });
    }
    for (const link of await deps.threads.list(deps.projectId)) {
        const status = link.pendingAskUserCount ? 'waiting for the user' : link.chatStatus ?? link.state;
        const mark = marks.threadMarks?.[`sandbox:${link.id}`];
        rows.push({
            title: link.title,
            threadId: link.id,
            ...(link.processId ? { processId: link.processId } : {}),
            ...(link.parentProcessId === deps.orchestratorProcessId ? { startedBy: 'the orchestrator' } : {}),
            where: 'sandbox',
            status,
            resolved: isResolvedThread({ status: link.chatStatus ?? link.state, activityAt: link.activityAt ?? link.updatedAt, mark }, marks.adoptedAt),
            ...(link.pullRequests?.length ? { pullRequests: link.pullRequests } : {}),
            ...(link.error ? { error: link.error } : {}),
        });
        // Chats the thread started inside its sandbox.
        for (const chat of link.sandboxChats ?? []) {
            rows.push({
                title: chat.title || chat.promptPreview || chat.processId,
                threadId: link.id,
                processId: chat.processId,
                startedBy: link.title,
                where: 'sandbox',
                status: chat.pendingAskUserCount ? 'waiting for the user' : chat.status,
                resolved: isResolvedThread({ status: chat.status, activityAt: chat.activityAt, mark: marks.threadMarks?.[`sandbox:${link.id}:${chat.processId}`] }, marks.adoptedAt),
            });
        }
    }
    return rows;
}
