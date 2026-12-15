/**
 * Per-chat settings and controls that ChatService runs directly: rename,
 * app metadata, delete, stop, compaction (run or cancel a queued one),
 * auto-compact, the Chat Pad, and pending usage-limit / restart resumes.
 *
 * These used to be REST routes under `/api/processes/:id` (PATCH, DELETE,
 * `/cancel`, `/compact`, `/auto-compact`, `/auto-compact/resume`, `/pad`,
 * `/usage-limit-retry`, `/restart-resume`). UpdateChat, DeleteChat, StopChat,
 * CompactChat and RetryNow are now the only way in, so the rules live here.
 */

import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import { isQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import type { AutoCompactSettingsRequest, ProcessAutoCompactState } from '@plusplusoneplusplus/coc-shared/coc';
import type { QueueExecutorBridge } from '../core/api-handler';
import { APIError } from '../errors';
import { emitPadUpdated } from '../streaming/sse-handler';
import { ChatPadStore, PadValidationError, type ChatPad, type ReplacePadInput } from '../pad/pad-store';
import { readEffectiveDisabledLlmTools } from '../preferences-handler';
import { processOperationAdmission } from './process-operation-admission';
import { cancelQueuedCompaction, compactProcess } from './compact-process';
import { parseAutoCompactSettings, resumeAutoCompact, saveAutoCompactSettings } from './auto-compact';
import { cancelConversation, type ConversationCancellationResult } from './cancel-conversation';

/** Metadata keys the server owns; apps can't write them. */
export const SERVER_OWNED_METADATA_KEYS = ['workspaceId', 'botControl', 'autoCompact'] as const;

/** Changes to a chat's own fields; unset = unchanged. */
export interface ChatPatch {
    /** Trimmed, at most 80 characters; empty clears it back to the generated title. */
    customTitle?: string | null;
    /** Keys to merge into the chat's metadata; null removes a key. */
    metadata?: Record<string, unknown>;
}

export interface CompactOutcome {
    state?: 'queued' | 'running' | 'completed' | 'failed';
    taskId?: string;
    success?: boolean;
    tokensRemoved?: number;
    messagesRemoved?: number;
    summaryContent?: string;
}

/** A Chat Pad write that started from an old revision; `pad` is the current one. */
export class PadConflictError extends Error {
    constructor(readonly pad: ChatPad) {
        super('Chat Pad has changed. Reload before saving.');
        this.name = 'PadConflictError';
    }
}

export interface ChatSettingsOps {
    patch(id: string, patch: ChatPatch): Promise<AIProcess>;
    remove(id: string): Promise<void>;
    /** Stop the chat's queued or running work. 409 when it already ended. */
    cancel(id: string): Promise<ConversationCancellationResult>;
    compact(id: string, instructions?: string): Promise<CompactOutcome>;
    /** Cancel a compaction still waiting in the queue. 409 when none is. */
    cancelCompaction(id: string): Promise<void>;
    setAutoCompact(id: string, settings: AutoCompactSettingsRequest): Promise<ProcessAutoCompactState>;
    resumeAutoCompact(id: string): Promise<ProcessAutoCompactState>;
    /** Undefined when the Chat Pad is off. */
    getPad(id: string): Promise<ChatPad | undefined>;
    /** Throws PadConflictError when `input.expectedRevision` is stale. */
    replacePad(id: string, input: ReplacePadInput): Promise<ChatPad>;
    /** False when the chat has no pending usage-limit retry. */
    cancelUsageLimitRetry(id: string): Promise<boolean>;
    /** False when the chat has no pending restart resume. */
    resumeRestartNow(id: string): Promise<boolean>;
    cancelRestartResume(id: string): Promise<boolean>;
}

export interface ChatSettingsDeps {
    store: ProcessStore;
    bridge?: QueueExecutorBridge;
    dataDir?: string;
    getLiveFeatureFlags?: () => { browserControlEnabled?: boolean; chatPadEnabled?: boolean } | undefined;
    /** Created after the routes, so read late. */
    getUsageLimitRetry?: () => { cancel(processId: string): Promise<boolean> } | undefined;
    getRestartResume?: () => { resumeNow(processId: string): Promise<boolean>; cancel(processId: string): Promise<boolean> } | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createChatSettingsOps(deps: ChatSettingsDeps): ChatSettingsOps {
    const { store, bridge, dataDir } = deps;
    const padStore = dataDir ? new ChatPadStore(store.getDatabase(), dataDir) : undefined;

    async function find(id: string): Promise<AIProcess> {
        const process = await store.getProcess(id) ?? (isQueueProcessId(id) ? await store.getProcess(toTaskId(id)) : undefined);
        if (!process) {throw new APIError(404, `chat ${id} not found`, 'NOT_FOUND');}
        return process;
    }

    function padTarget(process: AIProcess): { workspaceId: string; processId: string } | undefined {
        if (!padStore || deps.getLiveFeatureFlags?.()?.chatPadEnabled !== true) {return undefined;}
        const workspaceId = process.metadata?.workspaceId;
        return typeof workspaceId === 'string' && workspaceId ? { workspaceId, processId: process.id } : undefined;
    }

    return {
        async patch(id, patch) {
            const initial = await find(id);
            return processOperationAdmission.runExclusive(initial.id, async () => {
                const existing = await find(initial.id);
                const updates: Partial<AIProcess> = {};
                if (patch.metadata !== undefined) {
                    if (!isRecord(patch.metadata)) {throw new APIError(400, 'metadata must be an object');}
                    for (const key of SERVER_OWNED_METADATA_KEYS) {
                        if (key in patch.metadata) {throw new APIError(400, `metadata.${key} is managed by the server`);}
                    }
                    const browserMode = patch.metadata.browserMode;
                    if (browserMode !== undefined && browserMode !== null && typeof browserMode !== 'boolean') {
                        throw new APIError(400, 'browserMode must be a boolean');
                    }
                    if (browserMode === true) {
                        const workspaceId = existing.metadata?.workspaceId;
                        if (deps.getLiveFeatureFlags?.()?.browserControlEnabled !== true
                            || typeof workspaceId !== 'string'
                            || (dataDir && readEffectiveDisabledLlmTools(dataDir, workspaceId).includes('browser'))) {
                            throw new APIError(400, 'Browser control is disabled');
                        }
                    }
                    const next: Record<string, unknown> = { ...(existing.metadata ?? {}) };
                    for (const [key, value] of Object.entries(patch.metadata)) {
                        if (value === null) {delete next[key];} else {next[key] = value;}
                    }
                    updates.metadata = next as AIProcess['metadata'];
                }
                if (patch.customTitle !== undefined) {
                    const raw = patch.customTitle;
                    if (raw !== null && typeof raw !== 'string') {throw new APIError(400, 'customTitle must be a string or null');}
                    const trimmed = typeof raw === 'string' ? raw.trim() : '';
                    if (trimmed.length > 80) {throw new APIError(400, 'customTitle exceeds 80 characters');}
                    updates.customTitle = trimmed;
                }
                if (Object.keys(updates).length > 0) {await store.updateProcess(existing.id, updates);}
                // Keep the queue task's display name in step with a renamed chat.
                if (updates.customTitle !== undefined && isQueueProcessId(existing.id) && bridge) {
                    const displayName = updates.customTitle || existing.title || existing.promptPreview || existing.id;
                    bridge.updateTaskDisplayName?.(existing.id, displayName, { customTitle: updates.customTitle });
                }
                return find(existing.id);
            });
        },

        async remove(id) {
            await store.removeProcess((await find(id)).id);
        },

        async cancel(id) {
            const result = await cancelConversation(store, bridge, id, undefined);
            if (!result.cancelled) {throw new APIError(409, `Process is already in terminal state: ${result.status}`, 'CONFLICT');}
            return result;
        },

        async compact(id, instructions) {
            return (await compactProcess(store, await find(id), instructions?.trim() || undefined, bridge)).result as CompactOutcome;
        },

        async cancelCompaction(id) {
            const process = await find(id);
            if (!bridge || !await cancelQueuedCompaction(store, process, bridge)) {
                throw new APIError(409, 'Compaction is no longer queued.', 'COMPACTION_NOT_QUEUED');
            }
        },

        async setAutoCompact(id, settings) {
            const parsed = parseAutoCompactSettings(settings);
            if (typeof parsed === 'string') {throw new APIError(400, parsed);}
            const process = await find(id);
            const state = await saveAutoCompactSettings(store, process.id, process.metadata?.workspaceId as string | undefined, parsed);
            if (!state) {throw new APIError(404, `chat ${id} not found`, 'NOT_FOUND');}
            return state;
        },

        async resumeAutoCompact(id) {
            const process = await find(id);
            const state = await resumeAutoCompact(store, process.id, process.metadata?.workspaceId as string | undefined);
            if (!state) {throw new APIError(409, 'Auto-compact is not configured for this chat.', 'AUTO_COMPACT_NOT_CONFIGURED');}
            return state;
        },

        async getPad(id) {
            const target = padTarget(await find(id));
            return target ? padStore!.getPad(target.workspaceId, target.processId) : undefined;
        },

        async replacePad(id, input) {
            const target = padTarget(await find(id));
            if (!target) {throw new APIError(404, 'Chat Pad is disabled.', 'CHAT_PAD_DISABLED');}
            let result;
            try {
                result = padStore!.replacePad(target.workspaceId, target.processId, input);
            } catch (error) {
                if (error instanceof PadValidationError) {throw new APIError(400, error.message);}
                throw error;
            }
            if (!result.ok) {throw new PadConflictError(result.pad);}
            emitPadUpdated(store, target.processId, { ...result.pad, editor: 'user', changedRowIds: [] });
            return result.pad;
        },

        async cancelUsageLimitRetry(id) {
            const service = deps.getUsageLimitRetry?.();
            return service ? service.cancel((await find(id)).id) : false;
        },

        async resumeRestartNow(id) {
            const service = deps.getRestartResume?.();
            return service ? service.resumeNow((await find(id)).id) : false;
        },

        async cancelRestartResume(id) {
            const service = deps.getRestartResume?.();
            return service ? service.cancel((await find(id)).id) : false;
        },
    };
}
