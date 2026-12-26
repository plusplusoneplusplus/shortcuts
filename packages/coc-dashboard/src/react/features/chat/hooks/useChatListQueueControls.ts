/** The chat list's controls of the queue: pausing it, spacing its tasks, and acting on one queued task. */

import { useState, useMemo, useCallback, useLayoutEffect, useRef } from 'react';
import { useCocClient } from '../../../repos/cloneRouting';
import type { QueueFreezeDurationHours } from '../chat-list-context-menu';
import { type PauseMenuScope, type QueuePauseInsertOptions, type QueuePauseOptions, formatPauseRemaining, formatPauseResumeTime } from '../ChatListPauseMenus';
import { chatRpc } from '../../../api/chatRpc';
import { chatIdOfQueueTask } from '@plusplusoneplusplus/coc-api';
import { addPauseMarker, admitQueuedTask, cancelQueuedTask, freezeQueuedTask, moveQueuedTask, moveQueuedTaskToTop, moveQueuedTaskUp, removePauseMarker } from '../../../queue/queueControls';
import { tr } from '../../../../i18n';
import type { ChatListPaneProps } from '../ChatListPane';

interface UseChatListQueueControlsOptions extends Pick<ChatListPaneProps,
    'workspaceId' | 'quotaRoutingTarget' | 'now' | 'pausedUntil' | 'autopilotPausedUntil' | 'taskDelayUntil' | 'autopilotTaskDelayUntil'
    | 'onPauseResume' | 'onPauseResumeAutopilot' | 'onSetTaskDelay' | 'onSkipTaskDelay' | 'fetchQueue'> {
    cloneClient: ReturnType<typeof useCocClient>;
}

export function useChatListQueueControls({
    workspaceId, quotaRoutingTarget, now, pausedUntil, autopilotPausedUntil, taskDelayUntil, autopilotTaskDelayUntil,
    onPauseResume, onPauseResumeAutopilot, onSetTaskDelay, onSkipTaskDelay, fetchQueue, cloneClient,
}: UseChatListQueueControlsOptions) {
    const [insertingPauseAt, setInsertingPauseAt] = useState<number | null>(null);
    const [pauseMarkerMenuIndex, setPauseMarkerMenuIndex] = useState<number | null>(null);

    const [pauseMenuScope, setPauseMenuScope] = useState<PauseMenuScope | null>(null);
    const pauseMenuSession = useMemo(() => ({}), [pauseMenuScope, workspaceId, quotaRoutingTarget, cloneClient]);
    const pauseMenuSessionRef = useRef(pauseMenuSession);
    pauseMenuSessionRef.current = pauseMenuSession;
    useLayoutEffect(() => {
        setPauseMenuScope(null);
        setInsertingPauseAt(null);
        setPauseMarkerMenuIndex(null);
    }, [workspaceId, quotaRoutingTarget, cloneClient]);
    const queuePauseRemaining = formatPauseRemaining(pausedUntil, now);
    const autopilotPauseRemaining = formatPauseRemaining(autopilotPausedUntil, now);
    const queueTaskDelayRemaining = formatPauseRemaining(taskDelayUntil, now);
    const autopilotTaskDelayRemaining = formatPauseRemaining(autopilotTaskDelayUntil, now);
    const queuePauseResumeTime = formatPauseResumeTime(pausedUntil);

    const selectPauseDuration = useCallback((scope: PauseMenuScope, options?: QueuePauseOptions) => {
        if (scope === 'all') {
            onPauseResume(options);
        } else {
            onPauseResumeAutopilot?.(options);
        }
        setPauseMenuScope(null);
    }, [onPauseResume, onPauseResumeAutopilot]);

    const selectTaskDelay = useCallback(async (scope: PauseMenuScope, minutes: number | null) => {
        const session = pauseMenuSessionRef.current;
        await onSetTaskDelay(scope, minutes);
        if (pauseMenuSessionRef.current === session) setPauseMenuScope(null);
    }, [onSetTaskDelay]);

    const skipTaskDelay = useCallback(async (scope: PauseMenuScope) => {
        const session = pauseMenuSessionRef.current;
        await onSkipTaskDelay(scope);
        if (pauseMenuSessionRef.current === session) setPauseMenuScope(null);
    }, [onSkipTaskDelay]);

    const handleCancel = async (taskId: string) => {
        await cancelQueuedTask(chatRpc(cloneClient), taskId);
        fetchQueue();
    };

    const deleteChatDirect = async (taskId: string) => {
        if (workspaceId) {
            await chatRpc(cloneClient).deleteChat({ id: taskId });
        } else {
            await chatRpc(cloneClient).deleteChat({ id: chatIdOfQueueTask(taskId) });
        }
        fetchQueue();
    };

    const handleDeleteChat = async (taskId: string) => {
        if (!confirm(tr('chat.deleteThisChatThisCannotBe'))) return;
        await deleteChatDirect(taskId);
    };

    const handleMoveUp = async (taskId: string) => {
        await moveQueuedTaskUp(chatRpc(cloneClient), taskId);
        fetchQueue();
    };

    const handleMoveToTop = async (taskId: string) => {
        await moveQueuedTaskToTop(chatRpc(cloneClient), taskId);
        fetchQueue();
    };

    const handleMoveToPosition = async (taskId: string, newIndex: number) => {
        await moveQueuedTask(chatRpc(cloneClient), taskId, newIndex);
        fetchQueue();
    };

    const handleFreeze = async (taskId: string, durationHours?: QueueFreezeDurationHours) => {
        await freezeQueuedTask(chatRpc(cloneClient), taskId, true, durationHours);
        fetchQueue();
    };

    const handleUnfreeze = async (taskId: string) => {
        await freezeQueuedTask(chatRpc(cloneClient), taskId, false);
        fetchQueue();
    };

    const [isAdmitting, setIsAdmitting] = useState(false);

    const handleAdmit = async (taskId: string) => {
        setIsAdmitting(true);
        try {
            await admitQueuedTask(chatRpc(cloneClient), taskId, true);
            await fetchQueue();
        } finally {
            setIsAdmitting(false);
        }
    };

    const handleUnadmit = async (taskId: string) => {
        await admitQueuedTask(chatRpc(cloneClient), taskId, false);
        fetchQueue();
    };

    const handleInsertPauseMarker = async (afterIndex: number, options?: QueuePauseInsertOptions) => {
        setInsertingPauseAt(null);
        setPauseMarkerMenuIndex(null);
        await addPauseMarker(chatRpc(cloneClient), {
            afterIndex,
            repoId: workspaceId,
            durationHours: options?.durationHours,
            scope: options?.scope === 'autopilot' ? 'autopilot' : undefined,
        });
        fetchQueue();
    };

    const openPauseMarkerMenu = useCallback((afterIndex: number) => {
        setInsertingPauseAt(afterIndex);
        setPauseMarkerMenuIndex(current => current === afterIndex ? null : afterIndex);
    }, []);

    const handleRemovePauseMarker = async (markerId: string) => {
        await removePauseMarker(chatRpc(cloneClient), markerId);
        fetchQueue();
    };

    return {
        pauseMenuScope, setPauseMenuScope, selectPauseDuration, selectTaskDelay, skipTaskDelay,
        queuePauseRemaining, queuePauseResumeTime, autopilotPauseRemaining, queueTaskDelayRemaining, autopilotTaskDelayRemaining,
        insertingPauseAt, setInsertingPauseAt, pauseMarkerMenuIndex, setPauseMarkerMenuIndex,
        openPauseMarkerMenu, handleInsertPauseMarker, handleRemovePauseMarker,
        isAdmitting, handleAdmit, handleUnadmit, handleCancel, handleFreeze, handleUnfreeze,
        handleMoveUp, handleMoveToTop, handleMoveToPosition, deleteChatDirect, handleDeleteChat,
    };
}

export type ChatListQueueControls = ReturnType<typeof useChatListQueueControls>;
