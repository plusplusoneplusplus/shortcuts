import { useState, useEffect, useCallback, useRef } from 'react';
import { getCocClientForWorkspace } from '../../../repos/cloneRegistry';
import { isQueueProcessId, toTaskId } from '../../../utils/queue-process-id';
import type { AttachmentPayload } from '../../../types/attachments';
import type { EnqueueTaskRequest } from '@plusplusoneplusplus/coc-shared/coc';
import { gitService, isNotFound } from '../gitService';
import { enqueueTask } from '../../../queue/queueRpc';

export interface UseCommitChatBindingOptions {
    workspaceId: string;
    commitHash: string | undefined;
    commitMessage?: string;
}

export interface ReviewChatComposerSendOptions {
    mode?: string;
    context?: Record<string, unknown>;
    attachments?: AttachmentPayload[];
    provider?: string;
    model?: string;
    reasoningEffort?: string;
    /** Response style for this chat; validated server-side at the queue boundary. */
    chatStyle?: string;
    config?: Pick<NonNullable<EnqueueTaskRequest['config']>, 'effortTier'>;
    workingDirectory?: string;
}

export interface UseCommitChatBindingReturn {
    /** The queue task ID bound to this commit, or null if no chat exists */
    taskId: string | null;
    loading: boolean;
    error: string | null;
    /** Create a new chat for this commit. Returns the new taskId. */
    createChat: (prompt: string, options?: ReviewChatComposerSendOptions) => Promise<string | null>;
    /** Archive the currently bound chat and return this commit to an empty chat state. */
    startFreshChat: () => Promise<boolean>;
    /**
     * Point this commit at an existing conversation (drag-and-drop rebind).
     * Accepts either a queue process ID (`queue_abc`) or a bare task ID.
     */
    bindExistingChat: (processIdOrTaskId: string) => Promise<boolean>;
    /** True while the fresh-chat binding reset is in progress. */
    startingFresh: boolean;
}

export function useCommitChatBinding(opts: UseCommitChatBindingOptions): UseCommitChatBindingReturn {
    const { workspaceId, commitHash, commitMessage } = opts;
    const [taskId, setTaskId] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [startingFresh, setStartingFresh] = useState(false);
    const mountedRef = useRef(false);
    const currentRequestRef = useRef({ workspaceId, commitHash });
    currentRequestRef.current = { workspaceId, commitHash };
    // Mirrors `taskId` so a rebind can roll back to the value that was live when
    // it started without putting `taskId` in any callback's dependency array.
    const taskIdRef = useRef<string | null>(null);
    taskIdRef.current = taskId;

    useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
    }, []);

    const isCurrentRequest = useCallback((requestedWorkspaceId: string, requestedCommitHash: string | undefined) => (
        mountedRef.current
        && currentRequestRef.current.workspaceId === requestedWorkspaceId
        && currentRequestRef.current.commitHash === requestedCommitHash
    ), []);

    // Fetch binding when commitHash changes
    useEffect(() => {
        if (!commitHash) { setTaskId(null); setStartingFresh(false); return; }
        let cancelled = false;
        setLoading(true);
        setError(null);
        setTaskId(null);
        setStartingFresh(false);

        gitService(getCocClientForWorkspace(workspaceId)).getCommit({ repoId: workspaceId, sha: commitHash, skipFiles: true })
            .then(data => { if (!cancelled) setTaskId(data.commit?.chatId || null); })
            .catch(err => {
                if (cancelled) return;
                if (isNotFound(err)) setTaskId(null);
                else setError('Failed to load commit chat');
            })
            .finally(() => { if (!cancelled) setLoading(false); });

        return () => { cancelled = true; };
    }, [workspaceId, commitHash]);

    const createChat = useCallback(async (prompt: string, options: ReviewChatComposerSendOptions = {}): Promise<string | null> => {
        if (!commitHash) return null;
        const requestedWorkspaceId = workspaceId;
        const requestedCommitHash = commitHash;
        if (isCurrentRequest(requestedWorkspaceId, requestedCommitHash)) {
            setError(null);
        }
        try {
            // Create queue task
            const res = await enqueueTask(getCocClientForWorkspace(workspaceId), {
                type: 'chat',
                priority: 'normal',
                payload: {
                    kind: 'chat',
                    mode: options.mode ?? 'ask',
                    prompt,
                    ...(options.workingDirectory ? { workingDirectory: options.workingDirectory } : {}),
                    workspaceId,
                    ...(options.attachments && options.attachments.length > 0 ? { attachments: options.attachments } : {}),
                    ...(options.provider ? { provider: options.provider } : {}),
                    ...(options.model ? { model: options.model } : {}),
                    ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
                    ...(options.chatStyle ? { chatStyle: options.chatStyle } : {}),
                    context: {
                        ...(options.context ?? {}),
                        commitChat: { commitHash, commitMessage },
                    },
                },
                ...(options.config ? { config: options.config } : {}),
            });
            const newTaskId = res.task?.id ?? (res as { id?: string }).id;
            if (!newTaskId) throw new Error('Failed to create commit chat task');

            await gitService(getCocClientForWorkspace(workspaceId))
                .run({ repoId: workspaceId, op: { case: 'bindChat', value: { sha: commitHash, chatId: newTaskId } } });

            if (isCurrentRequest(requestedWorkspaceId, requestedCommitHash)) {
                setError(null);
                setTaskId(newTaskId);
            }
            return newTaskId;
        } catch (err: any) {
            if (isCurrentRequest(requestedWorkspaceId, requestedCommitHash)) {
                setError(err?.message ?? 'Failed to create commit chat');
            }
            return null;
        }
    }, [workspaceId, commitHash, commitMessage, isCurrentRequest]);

    const startFreshChat = useCallback(async (): Promise<boolean> => {
        if (!commitHash) return false;
        const requestedWorkspaceId = workspaceId;
        const requestedCommitHash = commitHash;
        if (isCurrentRequest(requestedWorkspaceId, requestedCommitHash)) {
            setStartingFresh(true);
            setError(null);
        }
        try {
            await gitService(getCocClientForWorkspace(workspaceId)).run({ repoId: workspaceId, op: { case: 'freshChat', value: commitHash } });
            if (isCurrentRequest(requestedWorkspaceId, requestedCommitHash)) {
                setTaskId(null);
                setError(null);
            }
            return true;
        } catch (err: any) {
            if (isCurrentRequest(requestedWorkspaceId, requestedCommitHash)) {
                setError(err?.message ?? 'Failed to start fresh commit chat');
            }
            return false;
        } finally {
            if (isCurrentRequest(requestedWorkspaceId, requestedCommitHash)) {
                setStartingFresh(false);
            }
        }
    }, [workspaceId, commitHash, isCurrentRequest]);

    /**
     * Rebind this commit to an existing conversation. The swap is optimistic —
     * `ChatDetail` remounts on the new taskId and loads it immediately — and
     * rolls back to the previously bound chat if the server rejects the write.
     */
    const bindExistingChat = useCallback(async (processIdOrTaskId: string): Promise<boolean> => {
        if (!commitHash) return false;
        const requestedWorkspaceId = workspaceId;
        const requestedCommitHash = commitHash;
        const nextTaskId = isQueueProcessId(processIdOrTaskId)
            ? toTaskId(processIdOrTaskId)
            : processIdOrTaskId;

        const previousTaskId = taskIdRef.current;
        // Dropping the chat that is already bound is a no-op, not a rewrite.
        if (previousTaskId === nextTaskId) return true;

        if (isCurrentRequest(requestedWorkspaceId, requestedCommitHash)) {
            setTaskId(nextTaskId);
            taskIdRef.current = nextTaskId;
            setError(null);
        }
        try {
            await gitService(getCocClientForWorkspace(requestedWorkspaceId))
                .run({ repoId: requestedWorkspaceId, op: { case: 'bindChat', value: { sha: requestedCommitHash, chatId: nextTaskId } } });
            return true;
        } catch (err: any) {
            if (isCurrentRequest(requestedWorkspaceId, requestedCommitHash)) {
                setTaskId(previousTaskId);
                taskIdRef.current = previousTaskId;
                setError(err?.message ?? 'Failed to attach chat to this commit');
            }
            return false;
        }
    }, [workspaceId, commitHash, isCurrentRequest]);

    return { taskId, loading, error, createChat, startFreshChat, startingFresh, bindExistingChat };
}
