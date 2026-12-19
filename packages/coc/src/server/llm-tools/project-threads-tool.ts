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
import type { RemoteProjectChat } from '@plusplusoneplusplus/coc-shared/coc';

export const PROJECT_THREADS_TOOL_NAME = 'project_threads';

/** Server-bound project thread capability (sandbox-backed threads). */
export interface ProjectThreadsCapability {
    /**
     * Start a thread in a fresh project sandbox. Resolves `undefined` when the
     * project runs its chats in the project folder and a sandbox is not required,
     * or when `mainWorkspaceId` is not one of its repos with a remote URL.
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
        /** Use a local sandbox when the project has no configured sandbox host. */
        requireSandbox?: boolean;
        /** Images (`img_…` ids) from the `parentProcessId` chat for the first message. */
        imageIds?: string[];
        /**
         * A repo the caller named (workspace id). A project repo with a remote
         * URL is checked out first; any other folder resolves `undefined`.
         */
        mainWorkspaceId?: string;
    }): Promise<RemoteProjectChat | undefined>;
    /** The project's sandbox chats, newest first. */
    list(projectId: string): Promise<RemoteProjectChat[]>;
    /**
     * The thread id when a chat (`serverId` `local` for this server's sandboxes)
     * is a project thread that reports each finished run back to
     * `parentProcessId`; undefined otherwise. Called as that chat sends the
     * thread a follow-up: a thread resolved since then reports again.
     */
    reportingThread?(projectId: string, target: { serverId: string; workspaceId: string; processId: string; parentProcessId: string }): string | undefined;
    /**
     * Where a thread of this project runs on another server, by its chat id
     * (`serverId` and `workspaceId` narrow the match); undefined when the
     * project has no such remote thread.
     */
    remoteThread?(projectId: string, target: { processId: string; serverId?: string; workspaceId?: string }): { serverId: string; workspaceId: string; processId: string } | undefined;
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
    /** Sandbox threads: the server it runs on (`local` or a remote id) and its sandbox id, for manage_sandbox. */
    server?: string;
    sandbox?: string;
    status: string;
    resolved: boolean;
    /** Last activity (ISO), when known. */
    activityAt?: string;
    pullRequests?: RemoteProjectChat['pullRequests'];
    error?: string;
    /** Whether its finished runs are handed back to the chat that started it. */
    report?: RemoteProjectChat['report'];
}

/** The project's Projects-look bookkeeping: when it was adopted and per-thread Resolve / Reopen marks. */
export interface ProjectThreadMarks {
    adoptedAt?: string;
    threadMarks?: Record<string, { resolved: boolean; at: string }>;
    /** Chats a project pause stopped mid-turn: listed as paused, not as resolved. */
    pausedChats?: string[];
}

export interface ProjectThreadsDeps {
    projectId: string;
    orchestratorProcessId: string;
    store: ProcessStore;
    threads: Pick<ProjectThreadsCapability, 'list'>;
    /** The project's adoptedAt and thread marks; absent counts only explicit Resolve marks. */
    readMarks?: () => ProjectThreadMarks | undefined;
    /** Another local project, for `project`: undefined when it is not a project on this server. */
    otherProject?: (projectId: string) => Promise<{ orchestratorProcessId?: string; readMarks?: () => ProjectThreadMarks | undefined } | undefined>;
}

export interface ProjectThreadsArgs {
    /** Another project on this server (id from list_projects); read-only. */
    project?: string;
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
            + 'with state, resolved flag, processId, who started it, pull requests and, for sandbox threads, `server` and `sandbox` (for manage_sandbox). Open threads are listed in full; resolved ones are counted, '
            + 'and listed newest first when include_resolved is true (paged with offset/limit). Archived threads are only counted (archivedCount); '
            + 'find them with search_conversations include_archived and read them with get_conversation. `project` lists another project on this server instead. Read-only.',
        parameters: {
            type: 'object',
            properties: {
                project: { type: 'string', description: 'Another project on this server to list (an id from list_projects). Default: this project.' },
                include_resolved: { type: 'boolean', description: 'Also list resolved threads (paged).' },
                offset: { type: 'number', description: `Resolved threads to skip (default 0).` },
                limit: { type: 'number', description: `Resolved threads to return (default ${DEFAULT_RESOLVED_PAGE}, max ${MAX_RESOLVED_PAGE}).` },
            },
        },
        handler: async (args): Promise<ProjectThreadsResult | { error: string }> => {
            try {
                let target: ProjectThreadsDeps = deps;
                if (args?.project !== undefined && args.project !== deps.projectId) {
                    const other = typeof args.project === 'string' && args.project ? await deps.otherProject?.(args.project) : undefined;
                    if (!other) return { error: `'${String(args.project)}' is not a project on this server. Use an id from list_projects; remote projects cannot be listed here.` };
                    target = { ...deps, projectId: args.project, orchestratorProcessId: other.orchestratorProcessId ?? '', readMarks: other.readMarks };
                }
                const rows = await listProjectThreads(target);
                const open = rows.filter(row => !row.resolved);
                const resolved = rows.filter(row => row.resolved);
                const result: ProjectThreadsResult = { threads: open, resolvedCount: resolved.length };
                const archivedCount = await countArchivedChats(target);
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

/**
 * Summaries count only questions that still wait on the user (a running
 * turn's, or posted ones after it ended), so any count means waiting.
 */
function waitsOnUser(status: string | undefined, pendingAskUserCount: number | undefined): boolean {
    return status !== 'cancelled' && (pendingAskUserCount ?? 0) > 0;
}

export async function listProjectThreads(deps: ProjectThreadsDeps): Promise<ProjectThreadRow[]> {
    const marks = deps.readMarks?.() ?? {};
    const rows: ProjectThreadRow[] = [];
    const chats = (await projectChats(deps)).filter(entry => entry.id !== deps.orchestratorProcessId);
    const paused = new Set(marks.pausedChats ?? []);
    const isPaused = (processId: string | undefined, status: string | undefined) => !!processId && status === 'cancelled' && paused.has(processId);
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
            status: isPaused(entry.id, entry.status) ? 'paused (continues when the project resumes)'
                : waitsOnUser(entry.status, entry.pendingAskUserCount) || (entry.openDecisionCount ?? 0) > 0 ? 'waiting for the user' : entry.status,
            resolved: !isPaused(entry.id, entry.status) && isResolvedThread({ status: entry.status, activityAt, mark: entry.resolution ?? marks.threadMarks?.[entry.id] }, marks.adoptedAt),
            ...(activityAt ? { activityAt } : {}),
        });
    }
    for (const link of await deps.threads.list(deps.projectId)) {
        // Nothing runs in a closed or deleted sandbox: a started thread there with no listed chat is finished.
        const closed = link.state === 'started' && !link.chatStatus && (link.sandboxStatus === 'parked' || link.sandboxStatus === 'removed');
        const chatStatus = link.chatStatus ?? (closed ? 'completed' : link.state);
        const linkPaused = isPaused(link.processId, chatStatus);
        const status = linkPaused ? 'paused (continues when the project resumes)'
            : link.chatLost ? 'failed (its chat was lost; start the thread again)'
                : waitsOnUser(chatStatus, link.pendingAskUserCount) ? 'waiting for the user' : chatStatus;
        // The thread's own mark (its chat's, or its sandbox's removal) and the project's: the later one wins.
        const mark = latestMark(link.resolvedAt ? { resolved: true, at: link.resolvedAt } : undefined, marks.threadMarks?.[`sandbox:${link.id}`]);
        rows.push({
            title: link.title,
            threadId: link.id,
            ...(link.processId ? { processId: link.processId } : {}),
            ...(link.parentProcessId === deps.orchestratorProcessId ? { startedBy: 'the orchestrator' } : {}),
            where: 'sandbox',
            ...(link.sandboxId ? { server: link.serverId, sandbox: link.sandboxId } : {}),
            status,
            resolved: !linkPaused && isResolvedThread({ status: chatStatus, activityAt: link.activityAt ?? link.updatedAt, mark }, marks.adoptedAt),
            ...(link.activityAt ?? link.updatedAt ? { activityAt: link.activityAt ?? link.updatedAt } : {}),
            ...(link.pullRequests?.length ? { pullRequests: link.pullRequests } : {}),
            ...(link.error && (!link.chatStatus || link.chatLost) ? { error: link.error } : {}),
            ...(link.report ? { report: link.report } : {}),
        });
        // Chats the thread started inside its sandbox.
        for (const chat of link.sandboxChats ?? []) {
            rows.push({
                title: chat.title || chat.promptPreview || chat.processId,
                threadId: link.id,
                processId: chat.processId,
                startedBy: link.title,
                where: 'sandbox',
                status: waitsOnUser(chat.status, chat.pendingAskUserCount) ? 'waiting for the user' : chat.status,
                resolved: isResolvedThread({
                    status: chat.status,
                    activityAt: chat.activityAt,
                    mark: latestMark(chat.resolvedAt ? { resolved: true, at: chat.resolvedAt } : undefined, marks.threadMarks?.[`sandbox:${link.id}:${chat.processId}`]),
                }, marks.adoptedAt),
                ...(chat.activityAt ? { activityAt: chat.activityAt } : {}),
            });
        }
    }
    return rows;
}

/** The later of two Resolve / Reopen marks, so a Reopen in the project outlasts an older Resolve on the thread. */
function latestMark(a: { resolved: boolean; at: string } | undefined, b: { resolved: boolean; at: string } | undefined): { resolved: boolean; at: string } | undefined {
    if (!a || !b) return a ?? b;
    return Date.parse(b.at) > Date.parse(a.at) ? b : a;
}

const DIGEST_MAX_OPEN = 15;
const DIGEST_MAX_RESOLVED = 5;
const DIGEST_RESOLVED_WINDOW_MS = 48 * 60 * 60 * 1000;

/** One listed thread as the orchestrator last saw it (what a later turn diffs against). */
export interface ProjectThreadsDigestEntry {
    id: string;
    title: string;
    state: string;
}

/** The rows a digest lists: open threads, then threads resolved in the last 48 hours, most recently active first. */
function digestRows(rows: readonly ProjectThreadRow[], now: number): ProjectThreadRow[] {
    const newestFirst = (a: ProjectThreadRow, b: ProjectThreadRow) => activityMs(b) - activityMs(a);
    const open = rows.filter(row => !row.resolved).sort(newestFirst).slice(0, DIGEST_MAX_OPEN);
    const resolved = rows.filter(row => row.resolved && now - activityMs(row) <= DIGEST_RESOLVED_WINDOW_MS)
        .sort(newestFirst).slice(0, DIGEST_MAX_RESOLVED);
    return [...open, ...resolved];
}

function activityMs(row: ProjectThreadRow): number {
    const t = Date.parse(row.activityAt ?? '');
    return Number.isFinite(t) ? t : 0;
}

function digestEntry(row: ProjectThreadRow): ProjectThreadsDigestEntry {
    return {
        id: row.processId ?? row.threadId ?? '?',
        title: row.title.replace(/\s+/g, ' ').slice(0, 100),
        state: row.resolved ? 'resolved' : row.status,
    };
}

function digestLine(row: ProjectThreadRow, now: number): string {
    const { id, title, state } = digestEntry(row);
    const at = activityMs(row);
    const ago = at ? `, active ${formatAgo(now - at)} ago` : '';
    return `- "${title}" (thread: ${id}; ${state}${ago})`;
}

/** What a digest of `rows` lists, for diffing the next turn's list against. */
export function projectThreadsDigestEntries(rows: readonly ProjectThreadRow[], now: number = Date.now()): ProjectThreadsDigestEntry[] {
    return digestRows(rows, now).map(digestEntry);
}

/**
 * A short list of the project's threads for the start of an orchestrator
 * turn, so it sees what it could continue before it starts a new thread:
 * open threads, then threads resolved in the last 48 hours, most recently
 * active first. Empty when the project has no such threads.
 */
export function formatProjectThreadsDigest(rows: readonly ProjectThreadRow[], now: number = Date.now()): string {
    const listed = digestRows(rows, now);
    if (!listed.length) return '';
    return [
        '[Project threads right now, most recent first. Before starting a new thread, check whether this message continues one of them; if so, send it there with `send_message` `thread`.]',
        ...listed.map(row => digestLine(row, now)),
    ].join('\n');
}

/**
 * Only what changed in the thread list since `previous` (the list the chat
 * already has): threads that are new or whose title or state changed, and
 * threads that dropped off the list. Empty when nothing changed. Every turn
 * stays in the chat's context, so repeating the whole list on each turn would
 * grow it by the full list every time.
 */
export function formatProjectThreadsDigestDelta(
    rows: readonly ProjectThreadRow[], previous: readonly ProjectThreadsDigestEntry[], now: number = Date.now(),
): string {
    const listed = digestRows(rows, now);
    const before = new Map(previous.map(entry => [entry.id, entry]));
    const changed = listed.filter(row => {
        const entry = digestEntry(row);
        const prior = before.get(entry.id);
        return !prior || prior.title !== entry.title || prior.state !== entry.state;
    });
    const listedIds = new Set(listed.map(row => digestEntry(row).id));
    const dropped = previous.filter(entry => !listedIds.has(entry.id));
    if (!changed.length && !dropped.length) return '';
    return [
        '[Project threads that changed since the last list (the others are as before; `project_threads` lists them all).]',
        ...changed.map(row => digestLine(row, now)),
        ...dropped.map(entry => `- "${entry.title}" (thread: ${entry.id}; no longer in the recent list)`),
    ].join('\n');
}

function formatAgo(ms: number): string {
    const minutes = Math.max(0, Math.round(ms / 60_000));
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.round(minutes / 60);
    if (hours < 48) return `${hours}h`;
    return `${Math.round(hours / 24)}d`;
}
