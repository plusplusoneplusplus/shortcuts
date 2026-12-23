/**
 * Factory that creates a `get_conversation` custom tool for the Copilot SDK.
 * The model calls this tool to fetch the full transcript of a past session
 * (typically discovered via `search_conversations`), compacted to fit within
 * a token budget so it doesn't blow context.
 *
 * Compaction is applied progressively in 5 levels until the result fits the
 * caller-supplied `maxChars` budget:
 *   0. Strip noise (timeline, images, tokenUsage, deleted/archived turns)
 *   1. Compact tool calls (1-line arg summary, truncated results)
 *   2. Drop unimportant tool calls (Read/Glob/Grep/etc.) entirely
 *   3. Truncate long assistant prose (head + tail)
 *   4. Drop middle turns (keep first 2 + last N that fit)
 *
 * All of it is native (`rust/core/src/llm_tools/conversations.rs`).
 *
 * Per-invocation factory pattern: each AI call gets its own tool instance
 * bound to the store instance, avoiding cross-request contamination.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { WorkspaceDirectory } from '../servers/workspace-directory';
import { nativeTool } from './native-tool';
import { transcriptTurn } from './search-conversations-tool';

export interface GetConversationArgs {
    processId: string;
    /** Remote clone key (`remote:<server>:<workspace>`) when the chat runs on another host. */
    workspaceId?: string;
    maxChars?: number;
    includeToolCalls?: boolean;
    fromTurn?: number;
    toTurn?: number;
}

export interface GetConversationToolOptions {
    /** ProcessStore instance. Must support `getConversationTurns` or `getProcess`. */
    store: ProcessStore;
    /** Optional default workspace ID used when calling `getProcess`. */
    workspaceId?: string;
    /** Routes reads of chats that run on other hosts through the remote-clone client. */
    directory?: WorkspaceDirectory;
    /** Where a thread of the caller's project runs on another server, by chat id (stored project links). */
    remoteThread?(processId: string): { serverId: string; workspaceId: string } | undefined;
}

/**
 * Create a `get_conversation` custom tool definition for the Copilot SDK.
 *
 * @param options Tool options (store + optional workspaceId).
 */
export function createGetConversationTool(options: GetConversationToolOptions) {
    const { store, workspaceId, directory, remoteThread } = options;

    const tool = nativeTool<GetConversationArgs>('get_conversation', {
        served: true,
        context: () => ({
            can: {
                process: !!store.getProcess,
                turns: !!store.getConversationTurns,
                remoteThread: !!remoteThread,
                remoteTurns: !!directory?.getRemoteChatTurns,
            },
        }),
        host: {
            'chats.process': async id => {
                const process = await store.getProcess(id, workspaceId);
                if (!process) return undefined;
                const { title, promptPreview, status, startTime, conversationTurns } = process;
                return { title, promptPreview, status, startTime, ...(store.getConversationTurns ? {} : { conversationTurns: conversationTurns?.map(transcriptTurn) }) };
            },
            'chats.turns': async id => (await store.getConversationTurns!(id))?.map(transcriptTurn),
            'threads.remote': id => remoteThread!(id),
            'directory.chatTurns': async (serverId, workspace, id) => {
                const read = await directory!.getRemoteChatTurns!(serverId, workspace, id);
                return read && { ...read, turns: read.turns.map(transcriptTurn) };
            },
        },
    });

    return { tool };
}
