/**
 * Factory that creates a `search_conversations` custom tool for the Copilot SDK.
 * The model calls this tool to search past AI conversation history using FTS5
 * full-text search. Requires a SQLite-backed ProcessStore.
 *
 * Four modes:
 *   1. Keyword search — FTS5 full-text search with optional AI summarization
 *   2. Recent browse — no query, returns metadata for recent sessions (zero LLM cost)
 *   3. Title lookup — literal displayed-title matching within a workspace
 *   4. This chat — keyword search of the calling chat's own earlier messages
 *
 * The search itself is native (`rust/core/src/llm_tools/conversations.rs`);
 * this file binds the store and the other servers to it.
 *
 * Per-invocation factory pattern: each AI call gets its own tool instance
 * bound to the store instance, avoiding cross-request contamination.
 */

import type { DashboardDiscoveryRuntime, DashboardWorkspaceTarget } from '@plusplusoneplusplus/coc-shared/coc';
import type { ConversationTurn, ProcessStore } from '@plusplusoneplusplus/forge';
import type { WorkspaceDirectory } from '../servers/workspace-directory';
import { nativeTool } from './native-tool';

export interface SearchConversationsArgs {
    query?: string;
    source?: 'registered' | 'dashboard';
    target?: DashboardWorkspaceTarget;
    title?: string;
    workspaceId?: string;
    since?: string;
    until?: string;
    limit?: number;
    offset?: number;
    summarize?: boolean;
    include_archived?: boolean;
    in_this_chat?: boolean;
}

/**
 * Metadata about a matched session, passed to the summarizer callback.
 */
export interface SessionMeta {
    processId: string;
    title?: string;
    startTime: string;
    status: string;
}

/**
 * Summarizer callback type.
 * Takes a truncated transcript and query, returns a focused summary or null on failure.
 */
export type Summarizer = (
    transcript: string,
    query: string,
    meta: SessionMeta,
) => Promise<string | null>;

export interface SearchConversationsToolOptions {
    /** ProcessStore instance (must support `searchConversations` for keyword search). */
    store: ProcessStore;
    /** Optional default workspace ID to scope searches. */
    workspaceId?: string;
    /** The current session: left out of the results, and what `in_this_chat` searches. */
    currentProcessId?: string;
    /** Optional summarizer callback for AI-generated session summaries. */
    summarizer?: Summarizer;
    /** Shared owner-server remote directory used by list_workspaces. */
    directory?: WorkspaceDirectory;
    getDashboardDiscovery?: () => DashboardDiscoveryRuntime | undefined;
}

/** The fields of a turn a transcript shows; the rest (timeline, images) stays here. */
export const transcriptTurn = ({ role, content, turnIndex, deletedAt, toolCalls }: ConversationTurn) => ({
    role, content, turnIndex, deletedAt,
    toolCalls: toolCalls?.map(({ name, args, status, result, error }) => ({ name, args, status, result, error })),
});

/** `since` and `until` cross as ISO strings; stores take dates. */
function withDates<T>({ since, until, ...filter }: T & { since?: string; until?: string }) {
    return { ...filter, since: since ? new Date(since) : undefined, until: until ? new Date(until) : undefined };
}

/**
 * Create a `search_conversations` custom tool definition for the Copilot SDK.
 *
 * @param storeOrOptions Either a ProcessStore directly (legacy 2-arg form) or an options object.
 * @param legacyWorkspaceId Optional workspace ID (only for legacy 2-arg call).
 */
export function createSearchConversationsTool(
    storeOrOptions: ProcessStore | SearchConversationsToolOptions,
    legacyWorkspaceId?: string,
) {
    // Support both legacy (store, workspaceId?) and new (options) signatures.
    // Options objects always have a `store` property; raw ProcessStore instances don't.
    const opts = 'store' in storeOrOptions ? storeOrOptions : { store: storeOrOptions, workspaceId: legacyWorkspaceId };
    const { store, workspaceId, currentProcessId, summarizer, directory } = opts as SearchConversationsToolOptions;
    const { getDashboardDiscovery } = opts as SearchConversationsToolOptions;

    const tool = nativeTool<SearchConversationsArgs>('search_conversations', {
        served: true,
        context: () => ({
            workspaceId,
            currentProcessId,
            can: {
                search: !!store.searchConversations,
                recent: !!store.listRecentProcesses,
                summaries: !!store.getProcessSummaries,
                turns: !!store.getConversationTurns,
                process: !!store.getProcess,
                summarize: !!summarizer,
                remoteSummaries: !!directory?.getRemoteChatSummaries,
            },
        }),
        host: {
            'chats.search': (query, filter) => store.searchConversations!(query, withDates(filter)),
            'chats.recent': filter => store.listRecentProcesses!(withDates(filter)),
            'chats.summaries': filter => store.getProcessSummaries!(withDates(filter)),
            'chats.turns': async id => (await store.getConversationTurns!(id))?.map(transcriptTurn),
            'chats.process': async id => ({ conversationTurns: (await store.getProcess(id))?.conversationTurns?.map(transcriptTurn) }),
            'chats.summarize': summarizer!,
            'workspaces.name': async id => (await store.getWorkspaces()).find(ws => ws.id === id)?.name,
            'directory.entry': async id => (await directory!.list()).entries.find(ws => ws.id === id),
            'directory.chatSummaries': (serverId, workspace, filter: { limit: number; offset: number }) => directory!.getRemoteChatSummaries!(serverId, workspace, withDates(filter)),
        },
        invocationHost: invocation => ({
            'dashboard.searchChats': (workspace, request) => getDashboardDiscovery?.()?.searchChats(workspace, request, invocation?.signal),
        }),
    });

    return { tool };
}
