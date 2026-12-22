/**
 * useQueueTaskGeneration — hook for submitting AI task generation to the queue.
 *
 * Instead of streaming results inline (like useTaskGeneration), this hook starts a task-generation chat
 * (ChatService.CreateChat with a queue `task` carrying `context.taskGeneration`) and returns immediately with its
 * queue task id.
 */

import { useState, useRef, useEffect, useCallback } from 'react';
import { ConnectError } from '@connectrpc/connect';
import { ChatService, taskGenerationTask } from '@plusplusoneplusplus/coc-api';
import { createRpcClient } from '../../api/rpc';
import { tr } from '../../../i18n';

const QUEUE_PREFIX = 'queue_';

// ── Request ──────────────────────────────────────────────────────────────

export interface QueueTaskGenerationParams {
    prompt: string;
    targetFolder?: string;
    name?: string;
    model?: string;
    provider?: string;
    reasoningEffort?: string;
    effortTier?: string;
    autoProviderRouting?: true;
    mode?: 'from-feature' | string;
    depth?: 'deep' | string;
    priority?: 'high' | 'normal' | 'low';
    images?: string[];
}

// ── Hook state ───────────────────────────────────────────────────────────

export type QueueTaskGenerationStatus = 'idle' | 'submitting' | 'queued' | 'error';

export interface UseQueueTaskGenerationReturn {
    enqueue: (params: QueueTaskGenerationParams) => Promise<void>;
    reset: () => void;

    status: QueueTaskGenerationStatus;
    taskId: string | null;
    error: string | null;
}

// ── Hook ─────────────────────────────────────────────────────────────────

export function useQueueTaskGeneration(wsId: string): UseQueueTaskGenerationReturn {
    const [status, setStatus] = useState<QueueTaskGenerationStatus>('idle');
    const [taskId, setTaskId] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);

    const mountedRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
    }, []);

    const reset = useCallback(() => {
        setStatus('idle');
        setTaskId(null);
        setError(null);
    }, []);

    const enqueue = useCallback(async (params: QueueTaskGenerationParams): Promise<void> => {
        if (mountedRef.current) {
            setStatus('submitting');
            setTaskId(null);
            setError(null);
        }

        let chatId: string | undefined;
        try {
            const res = await createRpcClient(ChatService).createChat({
                task: taskGenerationTask(wsId, params) as never,
            });
            chatId = res.chat?.id;
        } catch (err: unknown) {
            if (mountedRef.current) {
                setStatus('error');
                setError(err instanceof ConnectError ? err.rawMessage : err instanceof Error ? err.message || tr('tasks.networkError') : tr('tasks.networkError'));
            }
            return;
        }

        if (mountedRef.current) {
            setStatus('queued');
            setTaskId(chatId ? (chatId.startsWith(QUEUE_PREFIX) ? chatId.slice(QUEUE_PREFIX.length) : chatId) : null);
        }
    }, [wsId]);

    return {
        enqueue,
        reset,
        status,
        taskId,
        error,
    };
}
