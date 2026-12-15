/**
 * Chat reads (one chat with its history page, its turns, the summaries index,
 * process lists and full-text search), shared by the `/api/processes` read
 * routes and ChatService so both answer the same data.
 */

import type { AIProcess, AIProcessStatus, ConversationTurn, ProcessFilter, ProcessHistoryOptions, ProcessStore, QueuedTask, SearchFilter } from '@plusplusoneplusplus/forge';
import { getProcessInfo, isQueueProcessId, toQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import { isChatStyle, type ChatStyle } from '@plusplusoneplusplus/coc-shared/coc';
import type { QueueExecutorBridge } from '../core/api-handler';
import { stripExcludedFields } from '../core/api-handler';
import { badRequest } from '../errors';
import { projectRalphGrillingMetadata } from '../ralph/grilling-state';
import { normalizeChatMode, serializeCommitChatMetadata } from '../tasks/task-types';
import { projectProcessBotControl, projectProcessIndexBotControl } from './bot-control-read-model';
import { readChatHistory } from './chat-history-read-model';
import { buildJobPreviewProcess, buildMetadataProcess } from './process-metadata-read-model';

/**
 * Synthesize a minimal AIProcess from a QueuedTask.
 * Used when a process record hasn't been created yet — either because the
 * task is still queued, or because the queue executor has marked the task
 * `running` but hasn't yet persisted the AIProcess to the store. Mapping the
 * task's actual status (queued/running) avoids a race where SPA polling
 * receives a synthesized `queued` process for a task that is already running
 * and gets stuck in the PendingTaskInfoPanel.
 */
export function queuedTaskToProcess(task: QueuedTask): AIProcess {
    const prompt = task.displayName
        ?? (task.payload as any)?.prompt as string | undefined
        ?? '';
    // QueueStatus is a subset of AIProcessStatus (no 'cancelling'), so a direct
    // assignment satisfies the synthesised AIProcess shape.
    const status: AIProcessStatus = task.status;
    const payload = task.payload as any;
    return {
        id: toQueueProcessId(task.id),
        type: task.type || 'chat',
        status,
        promptPreview: prompt.slice(0, 57) + (prompt.length > 57 ? '...' : ''),
        fullPrompt: prompt,
        startTime: new Date(task.createdAt),
        title: task.displayName,
        workingDirectory: task.folderPath ?? payload?.workingDirectory,
        // Mirror the metadata the real process record will carry (see
        // process-lifecycle-runner) so the SPA can resolve the chat mode
        // before the executor starts — without it, a freshly enqueued
        // autopilot chat renders its composer in the default ask mode.
        metadata: {
            type: task.type || 'chat',
            queueTaskId: task.id,
            mode: normalizeChatMode(payload?.mode),
            workspaceId: payload?.workspaceId,
            ...(payload?.context?.browserMode === true ? { browserMode: true } : {}),
            ...(task.botControl && task.type === 'chat' && payload?.kind === 'chat'
                && task.repoId && payload.workspaceId === task.repoId && !payload.processId
                ? { botControl: task.botControl }
                : {}),
            // Carried here too so the i menu names the commit while the chat is
            // still queued, instead of gaining the row only once it starts.
            commitChat: serializeCommitChatMetadata(task.payload),
            // Same reason as `mode` above: the composer (and the i menu) must
            // show the style the run will actually use, not Default, while the
            // task is still queued.
            ...(isChatStyle(payload?.chatStyle) ? { chatStyle: payload.chatStyle as ChatStyle } : {}),
        },
    };
}

/**
 * Resolve a process by ID with a fallback for mismatched `queue_` prefixes.
 *
 * Forked processes (and other non-queue-created processes) have bare UUID IDs,
 * but the SPA may prefix them with `queue_` (the standard convention for
 * queue-created processes). This helper tries the given ID first, then falls
 * back to the bare ID (prefix stripped) or the prefixed ID, so lookups succeed
 * regardless of whether the caller added or omitted the `queue_` prefix.
 */
export async function resolveProcess(
    store: ProcessStore,
    id: string,
    workspaceId?: string,
    /** Read the chat without its turns, prompt or result (`getProcessInfo`). */
    light = false,
): Promise<AIProcess | undefined> {
    const read = (key: string) => light ? getProcessInfo(store, key, workspaceId) : store.getProcess(key, workspaceId);
    const proc = await read(id);
    if (proc) return !workspaceId || proc.metadata?.workspaceId === workspaceId ? proc : undefined;
    // Fallback: try the bare ID if the given ID has the queue_ prefix
    if (isQueueProcessId(id)) {
        const bareId = toTaskId(id);
        const bare = await read(bareId);
        return !workspaceId || bare?.metadata?.workspaceId === workspaceId ? bare : undefined;
    }
    return undefined;
}

export interface ChatReadOpsDeps {
    store: ProcessStore;
    bridge?: QueueExecutorBridge;
    dataDir?: string;
    /** Whether bot-control presentation is shown (live feature flag). */
    botControlEnabled?: () => boolean;
}

export interface ChatDetailOptions {
    workspaceId?: string;
    exclude?: string[];
    includeChildren?: boolean;
    /** Read a history page (latest `limit` turns) with the process. */
    history?: ProcessHistoryOptions;
    /** A job's bounded progress/result projection instead of the process; needs workspaceId. */
    preview?: boolean;
}

export interface ChatHistoryMetadata { oldestTurnIndex: number | null; hasMore: boolean; totalTurns: number; historyRevision: number }

export interface ChatDetail {
    process: AIProcess;
    children: AIProcess[];
    total: number;
    history?: ChatHistoryMetadata;
}

export type ChatReadOps = ReturnType<typeof createChatReadOps>;

export function createChatReadOps(deps: ChatReadOpsDeps) {
    const { store, bridge, dataDir } = deps;
    const project = (proc: AIProcess) => projectProcessBotControl(proc, deps.botControlEnabled?.() === true);

    /** One chat as `GET /api/processes/:id` answered it; undefined when there is none. */
    async function get(id: string, options: ChatDetailOptions = {}): Promise<ChatDetail | undefined> {
        const { workspaceId, exclude, preview } = options;
        if (preview && !workspaceId) {throw badRequest('workspace is required for job previews');}
        // Job previews are a bounded projection of their own; they never page history.
        const paging = !preview && options.history !== undefined;
        // A history page reads the row without its stored result and full
        // prompt (megabytes on long chats); views show the turns instead. A
        // chat with no turns yet still shows them, so it reads the full row.
        const history = paging ? await readChatHistory(store, id, workspaceId, { ...options.history, light: true }) : undefined;
        // Without the conversation only the chat's own row is needed: reading
        // every turn (and the stored result) here cost seconds on a long chat,
        // on the main thread, for each thread open and each message page.
        const light = !preview && !!exclude?.includes('conversation');
        const proc = paging
            ? (history && history.page.totalTurns === 0 ? (await resolveProcess(store, id, workspaceId)) ?? history.process : history?.process)
            : await resolveProcess(store, id, workspaceId, light);
        const historyMetadata = history ? {
            oldestTurnIndex: history.page.oldestTurnIndex,
            hasMore: history.page.hasMore,
            totalTurns: history.page.totalTurns,
            historyRevision: history.page.historyRevision,
        } : undefined;
        if (!proc) {
            // Synthesize a response for queued tasks that don't yet have a process record
            if (isQueueProcessId(id) && bridge) {
                const task = bridge.getTask?.(toTaskId(id));
                if (task && (!workspaceId || task.repoId === workspaceId)) {
                    const synthetic = queuedTaskToProcess(task);
                    const result = preview ? buildJobPreviewProcess(synthetic) : exclude ? stripExcludedFields(synthetic, exclude) : synthetic;
                    return { process: project(result), children: [], total: 0,
                        ...(paging ? { history: { oldestTurnIndex: null, hasMore: false, totalTurns: 0, historyRevision: 0 } } : {}),
                    };
                }
            }
            return undefined;
        }
        if (preview) {return { process: buildJobPreviewProcess(proc) as unknown as AIProcess, children: [], total: 0 };}
        const projected = dataDir ? await projectRalphGrillingMetadata(proc, dataDir) : proc;
        const result = project(exclude ? stripExcludedFields(projected, exclude) : buildMetadataProcess(projected));
        if (!options.includeChildren) {
            return { process: result, children: [], total: 0, ...(historyMetadata ? { history: historyMetadata } : {}) };
        }
        const childFilter: ProcessFilter = { workspaceId, parentProcessId: proc.id, exclude: exclude?.length ? exclude : ['conversation'] };
        if (!childFilter.workspaceId) {delete childFilter.workspaceId;}
        const children = await store.getAllProcesses(childFilter);
        const responseChildren = children.map(p => stripExcludedFields(p, childFilter.exclude)).map(project);
        return { process: result, children: responseChildren, total: children.length, ...(historyMetadata ? { history: historyMetadata } : {}) };
    }

    /** A page of a chat's turns, newest page first; undefined when there is no such chat. */
    async function turns(id: string, workspaceId: string | undefined, options: ProcessHistoryOptions) {
        return (await readChatHistory(store, id, workspaceId, { ...options, light: true }))?.page;
    }

    /** The summaries index, paged (limit 100 by default). */
    async function summaries(filter: ProcessFilter) {
        if (!store.getProcessSummaries) {throw badRequest('Summaries not supported by this store');}
        const limit = filter.limit ?? 100;
        const offset = filter.offset ?? 0;
        const { entries, total } = await store.getProcessSummaries({ ...filter, limit, offset });
        const enabled = deps.botControlEnabled?.() === true;
        return { summaries: entries.map(entry => projectProcessIndexBotControl(entry, enabled)), total, limit, offset };
    }

    /** Full processes, paged, with their total. */
    async function list(filter: ProcessFilter) {
        const countFilter: ProcessFilter = { ...filter };
        delete countFilter.limit;
        delete countFilter.offset;
        // limit 0: only the COUNT(*). Without it the store built every
        // matching summary (last-reply previews and all) just to count
        // them: 30-45 s for `limit=4` on a 7 GB database.
        const total = store.getProcessSummaries
            ? (await store.getProcessSummaries({ ...countFilter, limit: 0 })).total
            : await store.getProcessCount(countFilter);
        const limit = filter.limit ?? 100;
        const offset = filter.offset ?? 0;
        const processes = await store.getAllProcesses({ ...filter, limit, offset });
        const responseProcesses = (filter.exclude ? processes.map(p => stripExcludedFields(p, filter.exclude)) : processes).map(project);
        return { processes: responseProcesses as AIProcess[], total, limit, offset };
    }

    /** Full-text search over every conversation turn. */
    async function search(q: string, filter: ProcessFilter) {
        const query = q.trim();
        if (!query) {return { results: [], total: 0, query: '', limit: filter.limit ?? 50, offset: filter.offset ?? 0 };}
        if (!store.searchConversations) {throw badRequest('Full-text search not supported by this store backend');}
        const searchFilter: SearchFilter = {
            workspaceId: filter.workspaceId, status: filter.status, type: filter.type, since: filter.since, until: filter.until,
            limit: filter.limit ?? 50, offset: filter.offset ?? 0,
        };
        const { results, total } = await store.searchConversations(query, searchFilter);
        return { results, total, query, limit: searchFilter.limit!, offset: searchFilter.offset! };
    }

    /**
     * A chat's pinned turns with its (history-page) process, without reading
     * the whole chat; undefined when there is no such chat in `workspaceId`.
     */
    async function pinnedTurns(id: string, workspaceId?: string): Promise<{ process: AIProcess; turns: ConversationTurn[] } | undefined> {
        const proc = (await readChatHistory(store, id, workspaceId, { limit: 1 }))?.process;
        if (!proc) {return undefined;}
        const pins = (store as { getPinnedTurns?(processId: string): ConversationTurn[] }).getPinnedTurns;
        return { process: project(proc), turns: pins ? pins.call(store, proc.id) : [] };
    }

    return { get, turns, summaries, list, search, pinnedTurns, project };
}
