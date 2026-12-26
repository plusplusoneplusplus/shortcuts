/** Dragging rows of the chat list: a chat, a multi-selection or a whole group, onto a chat or a folder. */

import React, { useMemo, useCallback, useRef } from 'react';
import type { GroupFolderTarget } from '../group-folder-key';
import { createSessionContextDragPayload, writeSessionContextDragBundle, writeSessionContextDragData, type SessionContextDragPayload } from '../sessionContextDrag';
import { getChatTitle } from '../chat-list-task-utils';
import type { ChatListPaneProps } from '../ChatListPane';
import type { UseChatFolderDragDropResult } from './useChatFolderDragDrop';

/**
 * The drag image for a multi-selection drag: the primary row's title plus a count chip. The node must be in the
 * document when `setDragImage` snapshots it, so it is parked off-screen and the caller removes it on `dragend` — no
 * timer is involved, because a timer outliving component teardown is exactly the failure shape this feature has to
 * avoid.
 */
function createMultiSelectDragImage(
    dataTransfer: DataTransfer,
    label: string,
    count: number,
): HTMLElement | null {
    if (typeof document === 'undefined' || typeof (dataTransfer as any)?.setDragImage !== 'function') {return null;}
    const node = document.createElement('div');
    node.setAttribute('data-testid', 'chat-folder-drag-image');
    node.style.cssText = [
        'position:fixed', 'top:-1000px', 'left:-1000px', 'pointer-events:none',
        'padding:4px 8px', 'border-radius:4px', 'font:12px/1 sans-serif',
        'background:#1e1e1e', 'color:#cccccc', 'white-space:nowrap',
    ].join(';');
    node.textContent = count > 1 ? `${label}  (${count})` : label;
    document.body.appendChild(node);
    try {
        (dataTransfer as any).setDragImage(node, 12, 12);
    } catch {
        node.remove();
        return null;
    }
    return node;
}
interface UseChatListRowDragOptions extends Pick<ChatListPaneProps, 'running' | 'queued' | 'history' | 'workspaceId'> {
    selectedHistoryIds: Set<string>;
    folderDnd: UseChatFolderDragDropResult;
}

export function useChatListRowDrag({ running, queued, history, workspaceId, selectedHistoryIds, folderDnd }: UseChatListRowDragOptions) {
    const allTasks = useMemo(
        () => [...running, ...queued.filter((t: any) => t.kind !== 'pause-marker'), ...history],
        [running, queued, history],
    );

    /** The off-screen node handed to `setDragImage`, removed on `dragend`. */
    const chatDragImageRef = useRef<HTMLElement | null>(null);

    // Lookups used to bundle a multi-selection into a single drag payload.
    const taskById = useMemo(() => {
        const map = new Map<string, any>();
        for (const t of allTasks) {
            if (t && typeof t.id === 'string') map.set(t.id, t);
        }
        return map;
    }, [allTasks]);
    const runningIdSet = useMemo(() => new Set<string>(running.map((t: any) => t.id)), [running]);
    const queuedIdSet = useMemo(() => new Set<string>(queued.map((t: any) => t.id)), [queued]);

    // Build a chat drag payload for an arbitrary selected task, mirroring the per-row idSource logic (a
    // queued/running row without a processId resolves its queue-task id; everything else uses its process id).
    const buildChatSessionContextPayload = useCallback((task: any): SessionContextDragPayload | null => {
        const isRunningTask = runningIdSet.has(task.id);
        const isQueuedTask = queuedIdSet.has(task.id);
        return createSessionContextDragPayload(task, {
            activeWorkspaceId: workspaceId,
            idSource: task.processId || (!isRunningTask && !isQueuedTask) ? 'process' : 'queue-task',
        });
    }, [runningIdSet, queuedIdSet, workspaceId]);

    // Bundle every selected chat when a drag starts inside an active multi-selection; an unselected row carries just
    // itself. The dragged item stays first so singular readers see it as the primary.
    const handleChatRowDragStart = useCallback((
        e: React.DragEvent,
        task: any,
        primaryPayload: SessionContextDragPayload | null,
        folderFilable: boolean,
        groupFolder?: GroupFolderTarget,
    ) => {
        const draggedId = task.id as string;
        const inSelection = selectedHistoryIds.size > 1 && selectedHistoryIds.has(draggedId);
        // The dragged row stays first so singular readers see it as the primary.
        const selectionIds = inSelection
            ? [draggedId, ...[...selectedHistoryIds].filter(id => id !== draggedId)]
            : [draggedId];

        if (primaryPayload) {
            if (inSelection) {
                const selectedPayloads: SessionContextDragPayload[] = [];
                for (const id of selectionIds) {
                    if (id === draggedId) continue;
                    const selectedTask = taskById.get(id);
                    if (!selectedTask) continue;
                    const payload = buildChatSessionContextPayload(selectedTask);
                    if (payload) selectedPayloads.push(payload);
                }
                writeSessionContextDragBundle(e.dataTransfer, [primaryPayload, ...selectedPayloads]);
            } else {
                writeSessionContextDragData(e.dataTransfer, primaryPayload);
            }
        }

        // The folder-move flavour rides the SAME gesture, written last so its `effectAllowed = 'copyMove'` supersedes
        // the session-context writer's `'copy'`. A folder target then answers 'move' and a composer still answers
        // 'copy', so the cursor tells the truth either way. A row that ROOTS a filable group (today: a spawned tree's
        // root chat) writes the group flavour instead of its own id, so the drop files the whole tree — matching what
        // its context menu already does.
        const wroteMove = folderFilable && (groupFolder
            ? folderDnd.writeGroupRowMoveData(e.dataTransfer, groupFolder, selectionIds)
            : folderDnd.writeChatRowMoveData(e.dataTransfer, selectionIds));
        if (wroteMove) {
            if (selectionIds.length > 1) {
                chatDragImageRef.current = createMultiSelectDragImage(
                    e.dataTransfer,
                    getChatTitle(task),
                    selectionIds.length,
                );
            }
        }
        // `writeChatRowMoveData` is a stable callback, so this handler's identity tracks the selection only — a
        // folder highlight changing mid-drag must not re-create the row renderer that depends on it.
    }, [selectedHistoryIds, taskById, buildChatSessionContextPayload, folderDnd.writeChatRowMoveData, folderDnd.writeGroupRowMoveData]);

    /**
     * One end for every drag this list starts: drops the off-screen drag image, clears folder highlights, and stops
     * the edge auto-scroll — including a drag cancelled with Esc or released outside the window, both of which still
     * fire `dragend` on the source row.
     */
    const handleChatRowDragEnd = useCallback(() => {
        chatDragImageRef.current?.remove();
        chatDragImageRef.current = null;
        folderDnd.handleDragEnd();
    }, [folderDnd.handleDragEnd]);

    /**
     * Drag props for a whole-group row (a ralph session) so it can be dropped on a folder. The payload is tagged with
     * the group, so the drop issues one write against the group key rather than a batch over `memberIds` — the ids
     * ride along only so the "already in this folder" check has something to look at.
     *
     * Empty when folders are off or there is no workspace to file into, which leaves the row exactly as draggable as
     * it was before (Ralph rows still carry their session-context drag; the run rows stay undraggable).
     */
    const buildGroupRowDragProps = useCallback((target: GroupFolderTarget, memberIds: readonly string[]): {
        draggable?: boolean;
        onDragStart?: (e: React.DragEvent<HTMLDivElement>) => void;
        onDragEnd?: () => void;
    } => {
        if (!workspaceId) {return {};}
        return {
            draggable: true,
            onDragStart: (e: React.DragEvent<HTMLDivElement>) => {
                folderDnd.writeGroupRowMoveData(e.dataTransfer, target, memberIds);
            },
            onDragEnd: handleChatRowDragEnd,
        };
    }, [workspaceId, folderDnd.writeGroupRowMoveData, handleChatRowDragEnd]);

    return { handleChatRowDragStart, handleChatRowDragEnd, buildGroupRowDragProps };
}

export type ChatListRowDrag = ReturnType<typeof useChatListRowDrag>;
