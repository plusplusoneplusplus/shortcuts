/** Selecting history rows by click, range and long press, and opening the menu of a row, a selection or a group. */

import React, { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { useLongPress } from '../../../hooks/ui/useLongPress';
import type { RalphSession } from '../ralph-session-grouping';
import type { GroupFolderTarget } from '../group-folder-key';
import { type HistoryRangeInput, resolveHistoryRangeSelection } from '../chat-list-history-range';
import type { ChatListContextMenuState, GroupPinMenuTarget } from '../chat-list-context-menu';
import type { ChatListPaneProps } from '../ChatListPane';

interface UseChatListSelectionOptions extends Pick<ChatListPaneProps, 'onSelectTask' | 'isMobile'> {
    selectedHistoryIds: Set<string>;
    setSelectedHistoryIds: Dispatch<SetStateAction<Set<string>>>;
    anchorHistoryId: string | null;
    setAnchorHistoryId: Dispatch<SetStateAction<string | null>>;
    setContextMenu: Dispatch<SetStateAction<ChatListContextMenuState | null>>;
    /** Every history id a selection may hold; the rest are dropped from it. */
    visibleHistorySelectionIds: Set<string>;
}

export function useChatListSelection({
    onSelectTask, isMobile, selectedHistoryIds, setSelectedHistoryIds, anchorHistoryId, setAnchorHistoryId, setContextMenu, visibleHistorySelectionIds,
}: UseChatListSelectionOptions) {
    // ── History/archived long-press via shared useLongPress hook ──
    const historyLongPressTaskRef = useRef<string>('');

    const historyLongPress = useLongPress(
        (x: number, y: number) => {
            const taskId = historyLongPressTaskRef.current;
            const bulkIds =
                selectedHistoryIds.size >= 2 && selectedHistoryIds.has(taskId)
                    ? Array.from(selectedHistoryIds)
                    : undefined;
            setContextMenu({ x, y, taskId, taskStatus: 'completed', bulkIds });
        },
    );
    const groupLongPressTargetRef = useRef<{
        taskId: string;
        bulkIds?: string[];
        ralphSession?: RalphSession;
        groupPin: GroupPinMenuTarget;
        groupFolder?: GroupFolderTarget;
    } | null>(null);
    const groupLongPress = useLongPress(
        (x: number, y: number) => {
            const target = groupLongPressTargetRef.current;
            if (!target) return;
            if (target.bulkIds) setSelectedHistoryIds(new Set(target.bulkIds));
            else setSelectedHistoryIds(new Set());
            setContextMenu({
                x,
                y,
                taskId: target.taskId,
                taskStatus: 'completed',
                bulkIds: target.bulkIds,
                ralphSession: target.ralphSession,
                groupPin: target.groupPin,
                groupFolder: target.groupFolder,
            });
        },
    );

    // Clean up stale selection when the filtered list changes
    useEffect(() => {
        if (selectedHistoryIds.size === 0) return;
        const cleaned = new Set([...selectedHistoryIds].filter(id => visibleHistorySelectionIds.has(id)));
        if (cleaned.size !== selectedHistoryIds.size) {
            setSelectedHistoryIds(cleaned);
        }
    }, [visibleHistorySelectionIds, selectedHistoryIds]);

    const handleHistoryItemClick = useCallback(
        (e: React.MouseEvent, task: any, listForRange: HistoryRangeInput[]) => {
            const id = task.id as string;

            if (e.shiftKey && anchorHistoryId) {
                const selection = resolveHistoryRangeSelection(listForRange, anchorHistoryId, id);
                if (selection) {
                    setSelectedHistoryIds(selection);
                    return;
                }
            }

            if (e.ctrlKey || e.metaKey) {
                setSelectedHistoryIds(prev => {
                    const next = new Set(prev);
                    next.has(id) ? next.delete(id) : next.add(id);
                    return next;
                });
                setAnchorHistoryId(id);
                return;
            }

            // Plain click: clear multi-selection, open detail
            setSelectedHistoryIds(new Set());
            setAnchorHistoryId(id);
            onSelectTask(id, task);
        },
        [anchorHistoryId, onSelectTask],
    );

    const handleHistoryGroupClick = useCallback((
        e: React.MouseEvent,
        groupRangeId: string,
        listForRange: HistoryRangeInput[],
        onPlainClick: () => void,
    ) => {
        if (!isMobile && e.shiftKey && anchorHistoryId) {
            const selection = resolveHistoryRangeSelection(listForRange, anchorHistoryId, groupRangeId);
            if (selection) {
                setSelectedHistoryIds(selection);
                return;
            }
        }

        setSelectedHistoryIds(new Set());
        setAnchorHistoryId(groupRangeId);
        onPlainClick();
    }, [anchorHistoryId, isMobile]);

    const handleTaskContextMenu= useCallback((e: React.MouseEvent, taskId: string, taskStatus: 'running' | 'queued' | 'completed', groupFolder?: GroupFolderTarget) => {
        if (e.shiftKey) return; // Allow native browser context menu on shift+right-click
        e.preventDefault();
        e.stopPropagation();

        const bulkIds =
            taskStatus === 'completed' &&
            selectedHistoryIds.size >= 1 &&
            selectedHistoryIds.has(taskId)
                ? Array.from(selectedHistoryIds)
                : taskStatus === 'completed'
                    ? [taskId]
                    : undefined;

        // A multi-row selection is about those rows, not about the group the
        // right-clicked row happens to root, so the group affordance drops out.
        const groupTarget = bulkIds && bulkIds.length > 1 ? undefined : groupFolder;
        setContextMenu({ x: e.clientX, y: e.clientY, taskId, taskStatus, bulkIds, groupFolder: groupTarget });
    }, [selectedHistoryIds]);

    const closeContextMenu = useCallback(() => setContextMenu(null), []);

    return {
        historyLongPress, historyLongPressTaskRef, groupLongPress, groupLongPressTargetRef,
        handleHistoryItemClick, handleHistoryGroupClick, handleTaskContextMenu, closeContextMenu,
    };
}

export type ChatListSelection = ReturnType<typeof useChatListSelection>;
