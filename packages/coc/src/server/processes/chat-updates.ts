/**
 * Field changes on a chat (process) that ChatService.UpdateChat applies:
 * pinned, archived, unread, resolved, folder and moving to another workspace.
 *
 * These used to be one REST route each (`/api/processes/:id/pin`, `/archive`,
 * `/resolve`, `/folder`, `/move` and the batch forms); UpdateChat is now the
 * only way in, so the rules live here, next to the stores they write.
 */

import { clearAuthRefusal } from '../llm-tools/decision-tools';
import { cancelThreadResolveRequest } from './thread-auto-resolve';
import * as crypto from 'crypto';
import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import { isQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import { processOperationAdmission } from './process-operation-admission';
import { CHAT_FOLDER_GROUP_TYPE } from '@plusplusoneplusplus/coc-native';
import { applyFolder, processWorkspaceId, type ChatFolderGroupStore } from './chat-folders';

/** A refused change: 400 bad input, 404 unknown chat/folder/workspace, 409 busy. */
export class ChatUpdateError extends Error {
    constructor(readonly status: 400 | 404 | 409, message: string) {
        super(message);
        this.name = 'ChatUpdateError';
    }
}

export interface ChatUpdateStore extends Pick<ProcessStore, 'getProcess' | 'updateProcess' | 'getWorkspaces'>, Partial<Pick<ProcessStore, 'forkProcess' | 'onProcessChange' | 'getDatabase'>> {
    pinProcess(id: string, pinnedAt: string): void;
    unpinProcess(id: string): void;
    archiveProcess(id: string): void;
    unarchiveProcess(id: string): void;
    markSeen(id: string, seenAt: string): void;
    markUnseen(id: string): void;
}

export interface ChatUpdates {
    setPinned(id: string, pinned: boolean): Promise<void>;
    setArchived(id: string, archived: boolean): Promise<void>;
    /**
     * Mark the chat unread, or read. Read stores the chat's end time as its seen
     * stamp (the rule every unread check uses), or now while it has not ended.
     * Either way the chat's change is announced so other devices update.
     */
    setUnread(id: string, unread: boolean): Promise<void>;
    /** Projects look: resolve a finished chat, or reopen it. */
    setResolved(id: string, resolved: boolean): Promise<void>;
    /** File the chat into a folder of its workspace; null takes it out. */
    setFolder(id: string, folderId: string | null): Promise<void>;
    /** The folder the chat is filed in, or undefined. */
    folderOf(workspaceId: string, id: string): string | undefined;
    /**
     * Copy the chat into another workspace with its transcript and title (no
     * provider session, so the next turn rebuilds context there), archive the
     * original, and return the copy's id.
     */
    move(id: string, workspaceId: string): Promise<string>;
}

export interface ChatUpdateDeps {
    store: ChatUpdateStore;
    folders: ChatFolderGroupStore;
    getWsServer?: () => ProcessWebSocketServer | undefined;
}

export function createChatUpdates({ store, folders, getWsServer }: ChatUpdateDeps): ChatUpdates {
    async function find(id: string): Promise<AIProcess> {
        const process = await store.getProcess(id) ?? (isQueueProcessId(id) ? await store.getProcess(toTaskId(id)) : undefined);
        if (!process) {throw new ChatUpdateError(404, `chat ${id} not found`);}
        return process;
    }

    return {
        async setPinned(id, pinned) {
            const { id: processId } = await find(id);
            if (pinned) {
                store.pinProcess(processId, new Date().toISOString());
                // A pinned chat should always be visible.
                store.unarchiveProcess(processId);
            } else {
                store.unpinProcess(processId);
            }
        },

        async setArchived(id, archived) {
            const { id: processId } = await find(id);
            if (archived) {store.archiveProcess(processId);} else {store.unarchiveProcess(processId);}
        },

        async setUnread(id, unread) {
            const process = await find(id);
            if (unread) {
                store.markUnseen(process.id);
            } else {
                const ended = process.endTime ? new Date(process.endTime) : undefined;
                store.markSeen(process.id, (ended && !Number.isNaN(ended.getTime()) ? ended : new Date()).toISOString());
            }
            // Read state lives beside the process, so no process write announces it.
            store.onProcessChange?.({ type: 'process-updated', process });
        },

        async setResolved(id, resolved) {
            const process = await find(id);
            // A turn after `at` shows the chat in its live state again.
            const threadResolution = { resolved, at: new Date().toISOString() };
            await store.updateProcess(process.id, { metadata: { ...(process.metadata ?? {}), threadResolution } as AIProcess['metadata'] });
            // A Resolve or Reopen by hand settles the thread's own request either way.
            cancelThreadResolveRequest(store, process.id);
            // Resolving the thread ends a "GitHub refused the push" mark: the user has seen it.
            if (resolved) await clearAuthRefusal(store, process.id).catch(() => undefined);
        },

        async setFolder(id, folderId) {
            const process = await find(id);
            const workspaceId = processWorkspaceId(process);
            if (folderId !== null) {
                const scoped = folders.getGroup(workspaceId, folderId);
                if (!scoped || scoped.type !== CHAT_FOLDER_GROUP_TYPE) {
                    // Checked at write time, so a concurrent folder delete refuses instead of filing into nothing.
                    if (folders.findGroupAnywhere(folderId, { type: CHAT_FOLDER_GROUP_TYPE })) {
                        throw new ChatUpdateError(400, 'the folder belongs to a different workspace');
                    }
                    throw new ChatUpdateError(404, `folder ${folderId} not found`);
                }
            }
            applyFolder(folders, workspaceId, process.id, folderId);
        },

        folderOf(workspaceId, id) {
            return folders.findMembership(workspaceId, id, { type: CHAT_FOLDER_GROUP_TYPE })?.groupId;
        },

        async move(id, workspaceId) {
            const targetId = workspaceId.trim();
            if (!targetId) {throw new ChatUpdateError(400, 'a target workspace is required');}
            const proc = await find(id);
            if (!store.forkProcess) {throw new ChatUpdateError(400, 'moving chats is not supported by this store');}
            if (proc.metadata?.workspaceId === targetId) {throw new ChatUpdateError(400, 'the chat is already in that workspace');}
            if (proc.metadata?.botControl !== undefined) {throw new ChatUpdateError(400, 'a bot-controlled conversation can\'t be moved');}
            if (proc.status === 'running' || proc.status === 'queued' || proc.status === 'cancelling') {
                throw new ChatUpdateError(409, 'wait for the chat to finish before moving it');
            }
            const target = (await store.getWorkspaces()).find(ws => ws.id === targetId);
            if (!target) {throw new ChatUpdateError(404, `workspace ${targetId} not found`);}
            const fork = store.forkProcess.bind(store);
            return processOperationAdmission.runExclusive(proc.id, async () => {
                const moved = await fork(proc.id, crypto.randomUUID(), undefined, {
                    workspaceId: target.id,
                    workingDirectory: target.rootPath,
                    keepTitle: true,
                });
                await store.updateProcess(proc.id, {
                    archived: true,
                    metadata: { ...(proc.metadata ?? {}), movedToProcessId: moved.id, movedToWorkspaceId: target.id } as AIProcess['metadata'],
                });
                getWsServer?.()?.broadcastProcessEvent({
                    type: 'process-added',
                    process: {
                        id: moved.id,
                        status: moved.status,
                        type: moved.type ?? 'chat',
                        promptPreview: moved.promptPreview,
                        startTime: moved.startTime.toISOString(),
                        endTime: moved.endTime?.toISOString(),
                        title: moved.title,
                        workspaceId: target.id,
                    },
                });
                return moved.id;
            });
        },
    };
}
