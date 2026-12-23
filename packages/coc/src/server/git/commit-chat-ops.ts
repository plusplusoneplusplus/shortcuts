/**
 * Commit -> chat bindings: which chat belongs to a commit, kept across amends
 * and rebases. Shared by GitService (Run bind_chat / unbind_chat / rebind_chat
 * / fresh_chat, GetCommit.chat_id) and the commit-chat-bindings REST routes.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { isQueueProcessId, toQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import { readCommitChatContext } from '@plusplusoneplusplus/coc-native';
import { badRequest, notFound } from '../errors';
import { CommitChatBindingStore, type ChatBindings as CommitChatBindings } from '@plusplusoneplusplus/coc-native';
import { startFreshLensChat } from '../processes/fresh-lens-chat-binding';

const COMMIT_HASH_RE = /^[a-f0-9]{4,40}$/;

export interface CommitChatOps {
    list(workspaceId: string): CommitChatBindings;
    /** The bound chat's task id, or undefined. */
    get(workspaceId: string, hash: string): string | undefined;
    bind(workspaceId: string, hash: string, taskId: string): void;
    unbind(workspaceId: string, hash: string): void;
    /** Moves the binding to `newHash`; returns its task id. NotFound when none. */
    rebind(workspaceId: string, oldHash: string, newHash: string): Promise<string>;
    /** Archives the bound chat and drops the binding; the archived task id, or null when the chat was gone. */
    fresh(workspaceId: string, hash: string): Promise<string | null>;
}

export function requireCommitHash(value: unknown, field: string): string {
    if (typeof value !== 'string' || !COMMIT_HASH_RE.test(value)) {
        throw badRequest(`Missing or invalid field: ${field}`);
    }
    return value;
}

/**
 * Point the bound process's stored commit association at `newHash` after an
 * amend/rebase rebind, keeping any saved commit message. The binding stores a
 * task ID, which may be persisted either bare or with the `queue_` prefix, so
 * both forms are tried. A binding whose process no longer exists is left alone.
 */
async function syncBoundProcessCommitHash(store: ProcessStore, workspaceId: string, taskId: string, newHash: string): Promise<void> {
    const bareId = isQueueProcessId(taskId) ? toTaskId(taskId) : taskId;
    const proc = await store.getProcess(bareId, workspaceId)
        ?? await store.getProcess(toQueueProcessId(bareId), workspaceId);
    if (!proc) {return;}
    const existing = readCommitChatContext(proc.metadata?.commitChat);
    await store.updateProcess(proc.id, {
        metadata: {
            ...(proc.metadata ?? {}),
            type: proc.metadata?.type ?? proc.type,
            commitChat: {
                commitHash: newHash,
                ...(existing?.commitMessage ? { commitMessage: existing.commitMessage } : {}),
            },
        },
    });
}

export function createCommitChatOps(deps: { store: ProcessStore; db: NativeDatabase }): CommitChatOps {
    const { store } = deps;
    const bindings = new CommitChatBindingStore(deps.db);
    return {
        list: (workspaceId) => bindings.load(workspaceId),
        get: (workspaceId, hash) => bindings.get(workspaceId, requireCommitHash(hash, 'sha'))?.taskId,
        bind(workspaceId, hash, taskId) {
            requireCommitHash(hash, 'commitHash');
            if (typeof taskId !== 'string' || taskId.length === 0) {throw badRequest('Missing or invalid field: taskId');}
            bindings.bind(workspaceId, hash, taskId);
        },
        unbind(workspaceId, hash) {
            bindings.unbind(workspaceId, requireCommitHash(hash, 'commitHash'));
        },
        async rebind(workspaceId, oldHash, newHash) {
            requireCommitHash(oldHash, 'oldHash');
            requireCommitHash(newHash, 'newHash');
            if (!bindings.rebind(workspaceId, oldHash, newHash)) {throw notFound('Binding');}
            const taskId = bindings.get(workspaceId, newHash)!.taskId;
            try {
                await syncBoundProcessCommitHash(store, workspaceId, taskId, newHash);
            } catch (error) {
                // Roll back so routing and the displayed commit never disagree.
                bindings.rebind(workspaceId, newHash, oldHash);
                throw error;
            }
            return taskId;
        },
        fresh(workspaceId, hash) {
            requireCommitHash(hash, 'commitHash');
            return startFreshLensChat({
                store,
                workspaceId,
                binding: bindings.get(workspaceId, hash),
                unbind: () => bindings.unbind(workspaceId, hash),
            });
        },
    };
}
