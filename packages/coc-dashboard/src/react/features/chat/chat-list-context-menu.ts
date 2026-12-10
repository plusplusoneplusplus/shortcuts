/**
 * Context-menu items for the chat list: single rows, bulk selections, and
 * grouped rows (Ralph sessions, for-each and map-reduce runs, pinned groups).
 */

import type React from 'react';
import type { ProcessGroupPinType, QueueFreezeDurationHours } from '@plusplusoneplusplus/coc-client';
import type { ContextMenuItem } from '../../tasks/comments/ContextMenu';
import type { RalphSession } from './ralph-session-grouping';
import type { ForEachRunGroup } from './for-each-run-grouping';
import type { MapReduceRunGroup } from './map-reduce-run-grouping';
import type { GroupFolderTarget } from './group-folder-key';
import { copyToClipboard } from '../../utils/format';
import { formatMetadataText } from './conversation/ConversationMetadataPopover';
import { buildForEachRunCopyInfo, buildMapReduceRunCopyInfo, buildRalphSessionCopyInfo } from './task-group-copy-info';

/** Preset hold lengths offered under the per-task "Freeze for…" submenu. */
const FREEZE_DURATION_PRESETS: readonly QueueFreezeDurationHours[] = [1, 2, 4, 8, 24];

export type GroupPinMenuTarget = {
    type: ProcessGroupPinType;
    groupId: string;
    isPinned: boolean;
    label: string;
};

export interface ChatListContextMenuState {
    x: number;
    y: number;
    taskId: string;
    taskStatus: 'running' | 'queued' | 'completed';
    bulkIds?: string[];
    ralphSession?: RalphSession;
    forEachRun?: ForEachRunGroup;
    mapReduceRun?: MapReduceRunGroup;
    groupPin?: GroupPinMenuTarget;
    /** Present when the row is a filable group; "Move to folder" then files the group (AC-03). */
    groupFolder?: GroupFolderTarget;
}

type TaskAction = (taskId: string) => unknown;
type ChatIdsAction = ((ids: string[]) => unknown) | undefined;

export interface ChatListContextMenuContext {
    contextMenu: ChatListContextMenuState | null;
    queued: any[];
    running: any[];
    history: any[];
    unseenProcessIds: Set<string> | undefined;
    pinnedChatIds: Set<string>;
    archivedChatIds: Set<string>;
    onMarkRead: ((taskId: string) => void) | undefined;
    onMarkUnread: ((taskId: string) => void) | undefined;
    onPinChat: ((taskId: string) => void) | undefined;
    onUnpinChat: ((taskId: string) => void) | undefined;
    onArchiveChat: ((taskId: string) => void) | undefined;
    onUnarchiveChat: ((taskId: string) => void) | undefined;
    onArchiveChats: ChatIdsAction;
    onUnarchiveChats: ChatIdsAction;
    onSetGroupPin: ((type: ProcessGroupPinType, groupId: string, pinned: boolean) => void) | undefined;
    setGroupPinned: (type: ProcessGroupPinType, groupId: string, pinned: boolean) => void;
    closeContextMenu: () => void;
    deleteChatDirect: TaskAction;
    isAutopilotPaused: boolean | undefined;
    buildMoveToFolderItems: (ids: readonly string[]) => ContextMenuItem[];
    buildGroupMoveToFolderItems: (target: GroupFolderTarget) => ContextMenuItem[];
    handleAdmit: TaskAction;
    handleCancel: TaskAction;
    handleDeleteChat: TaskAction;
    handleFreeze: (taskId: string, durationHours?: QueueFreezeDurationHours) => unknown;
    handleMoveToTop: TaskAction;
    handleMoveUp: TaskAction;
    handleUnadmit: TaskAction;
    handleUnfreeze: TaskAction;
    setRenameTarget: React.Dispatch<React.SetStateAction<{ taskId: string; title: string } | null>>;
    setSelectedHistoryIds: React.Dispatch<React.SetStateAction<Set<string>>>;
    setSummarizeDialogIds: React.Dispatch<React.SetStateAction<string[]>>;
    setSummarizeDialogOpen: React.Dispatch<React.SetStateAction<boolean>>;
}

export function buildChatListContextMenuItems(ctx: ChatListContextMenuContext): ContextMenuItem[] {
    const {
        contextMenu,
        queued,
        running,
        history,
        unseenProcessIds,
        pinnedChatIds,
        archivedChatIds,
        onMarkRead,
        onMarkUnread,
        onPinChat,
        onUnpinChat,
        onArchiveChat,
        onUnarchiveChat,
        onArchiveChats,
        onUnarchiveChats,
        onSetGroupPin,
        setGroupPinned,
        closeContextMenu,
        deleteChatDirect,
        isAutopilotPaused,
        buildMoveToFolderItems,
        buildGroupMoveToFolderItems,
        handleAdmit,
        handleCancel,
        handleDeleteChat,
        handleFreeze,
        handleMoveToTop,
        handleMoveUp,
        handleUnadmit,
        handleUnfreeze,
        setRenameTarget,
        setSelectedHistoryIds,
        setSummarizeDialogIds,
        setSummarizeDialogOpen,
    } = ctx;
    if (!contextMenu) return [];
    const { taskId, taskStatus } = contextMenu;
    const groupPinAction = contextMenu.groupPin && onSetGroupPin
        ? {
            label: contextMenu.groupPin.isPinned ? 'Unpin' : 'Pin to top',
            icon: '📌',
            onClick: () => {
                setGroupPinned(contextMenu.groupPin!.type, contextMenu.groupPin!.groupId, !contextMenu.groupPin!.isPinned);
                closeContextMenu();
            },
        }
        : null;

    if (contextMenu.groupPin && !contextMenu.bulkIds) {
        return [
            ...(groupPinAction ? [groupPinAction] : []),
            ...(contextMenu.groupFolder ? buildGroupMoveToFolderItems(contextMenu.groupFolder) : []),
            ...(contextMenu.forEachRun ? [{
                label: 'Copy run info',
                icon: '📎',
                onClick: () => {
                    const group = contextMenu.forEachRun!;
                    const lines = [
                        `For Each run ${group.runId}`,
                        `Status: ${group.run.status}`,
                        `Items: ${group.run.itemCount}`,
                        `Updated: ${group.run.updatedAt ?? group.run.completedAt ?? group.run.createdAt}`,
                        'Processes:',
                        ...group.children.map(child => `  - ${child.id}`),
                    ];
                    void copyToClipboard(lines.join('\n'));
                    closeContextMenu();
                },
            }] : []),
            ...(contextMenu.mapReduceRun ? [{
                label: 'Copy run info',
                icon: '📎',
                onClick: () => {
                    const group = contextMenu.mapReduceRun!;
                    const lines = [
                        `Map Reduce run ${group.runId}`,
                        `Status: ${group.run.status}`,
                        `Map items: ${group.run.itemCount}`,
                        `Reduce: ${group.run.reduceStatus}`,
                        `Updated: ${group.run.updatedAt ?? group.run.completedAt ?? group.run.createdAt}`,
                        'Processes:',
                        ...group.children.map(child => `  - ${child.id}`),
                    ];
                    void copyToClipboard(lines.join('\n'));
                    closeContextMenu();
                },
            }] : []),
        ];
    }

    // Bulk context menu for multi-selected completed tasks
    if (contextMenu.bulkIds) {
        const ids = contextMenu.bulkIds;
        const anyUnseen   = ids.some(id => unseenProcessIds?.has(id));
        const anySeen     = ids.some(id => !unseenProcessIds?.has(id));
        const anyPinned   = ids.some(id => pinnedChatIds?.has(id));
        const anyUnpinned = ids.some(id => !pinnedChatIds?.has(id));
        const anyArchived   = ids.some(id => archivedChatIds?.has(id));
        const anyUnarchived = ids.some(id => !archivedChatIds?.has(id));
        return [
            { label: `${ids.length} tasks selected`, icon: '', disabled: true, onClick: () => {} },
            { label: '', icon: '', separator: true, onClick: () => {} },
            ...(anyUnseen && onMarkRead    ? [{ label: 'Mark as Read',   icon: '✓', onClick: () => { ids.forEach(id => onMarkRead!(id));   closeContextMenu(); } }] : []),
            ...(anySeen && onMarkUnread    ? [{ label: 'Mark as Unread', icon: '●', onClick: () => { ids.forEach(id => onMarkUnread!(id)); closeContextMenu(); } }] : []),
            ...(groupPinAction ? [groupPinAction] : []),
            ...(!groupPinAction && anyPinned && onUnpinChat   ? [{ label: 'Unpin',          icon: '📌', onClick: () => { ids.forEach(id => onUnpinChat!(id)); closeContextMenu(); } }] : []),
            ...(!groupPinAction && anyUnpinned && onPinChat   ? [{ label: 'Pin to top',     icon: '📌', onClick: () => { ids.forEach(id => onPinChat!(id));   closeContextMenu(); } }] : []),
            ...(contextMenu.groupFolder
                ? buildGroupMoveToFolderItems(contextMenu.groupFolder)
                : buildMoveToFolderItems(ids)),
            ...(anyUnarchived && onArchiveChats  ? [{ label: 'Archive',   icon: '📦', onClick: () => { onArchiveChats!(ids);   closeContextMenu(); } }] : []),
            ...(anyArchived  && onUnarchiveChats ? [{ label: 'Unarchive', icon: '📤', onClick: () => { onUnarchiveChats!(ids); closeContextMenu(); } }] : []),
            ...(ids.length <= 20 ? [{
                label: ids.length === 1 ? 'Summarize chat' : `Summarize ${ids.length} chats`,
                icon: '📝',
                onClick: () => {
                    closeContextMenu();
                    setSummarizeDialogIds(ids);
                    setSummarizeDialogOpen(true);
                },
            }] : []),
            {
                label: ids.length === 1 ? 'Copy metadata' : `Copy metadata (${ids.length} chats)`,
                icon: '📋',
                onClick: () => {
                    const tasks = ids
                        .map(id => history.find((t: any) => t.id === id))
                        .filter(Boolean);
                    const text = tasks.map(t => formatMetadataText(t)).join('\n\n---\n\n');
                    void copyToClipboard(text);
                    closeContextMenu();
                },
            },
            ...(contextMenu.forEachRun ? [{
                label: 'Copy run info',
                icon: '📎',
                onClick: () => {
                    void copyToClipboard(buildForEachRunCopyInfo(contextMenu.forEachRun!, ids));
                    closeContextMenu();
                },
            }] : []),
            ...(contextMenu.mapReduceRun ? [{
                label: 'Copy run info',
                icon: '📎',
                onClick: () => {
                    void copyToClipboard(buildMapReduceRunCopyInfo(contextMenu.mapReduceRun!, ids));
                    closeContextMenu();
                },
            }] : []),
            ...(contextMenu.ralphSession ? [{
                label: 'Copy session info',
                icon: '📎',
                onClick: () => {
                    void copyToClipboard(buildRalphSessionCopyInfo(contextMenu.ralphSession!, ids));
                    closeContextMenu();
                },
            }] : []),
            // Rename available only for single-item selection
            ...(ids.length === 1 ? [{
                label: 'Rename', icon: '✏️', onClick: () => {
                    const task = history.find(t => t.id === ids[0]);
                    setRenameTarget({ taskId: ids[0], title: task?.displayName || task?.title || task?.type || '' });
                    closeContextMenu();
                },
            }] : []),
            { label: '', icon: '', separator: true, onClick: () => {} },
            { label: `Delete ${ids.length} chats…`, icon: '🗑', onClick: () => {
                if (confirm(`Delete ${ids.length} chats? This cannot be undone.`)) {
                    ids.forEach(id => deleteChatDirect(id));
                    setSelectedHistoryIds(new Set());
                }
                closeContextMenu();
            }},
        ];
    }

    if (taskStatus === 'running') {
        const isPinned = pinnedChatIds?.has(taskId) ?? false;
        return [
            ...(isPinned && onUnpinChat ? [{ label: 'Unpin', icon: '📌', onClick: () => onUnpinChat(taskId) }] : []),
            ...(!isPinned && onPinChat ? [{ label: 'Pin to top', icon: '📌', onClick: () => onPinChat(taskId) }] : []),
            ...(contextMenu.groupFolder
                ? buildGroupMoveToFolderItems(contextMenu.groupFolder)
                : buildMoveToFolderItems([taskId])),
            { label: 'Copy metadata', icon: '📋', onClick: () => {
                const task = running.find((t: any) => t.id === taskId);
                if (task) void copyToClipboard(formatMetadataText(task));
                closeContextMenu();
            }},
            { label: '', icon: '', separator: true, onClick: () => {} },
            { label: 'Cancel', icon: '✕', onClick: () => handleCancel(taskId) },
        ];
    }
    if (taskStatus === 'completed') {
        const isUnseen = unseenProcessIds?.has(taskId) ?? false;
        const isPinned = pinnedChatIds?.has(taskId) ?? false;
        const isArchived = archivedChatIds?.has(taskId) ?? false;
        const task = history.find(t => t.id === taskId);
        return [
            ...(isPinned && onUnpinChat ? [{ label: 'Unpin', icon: '📌', onClick: () => onUnpinChat(taskId) }] : []),
            ...(!isPinned && onPinChat ? [{ label: 'Pin to top', icon: '📌', onClick: () => onPinChat(taskId) }] : []),
            ...(isUnseen && onMarkRead ? [{ label: 'Mark as Read', icon: '✓', onClick: () => onMarkRead(taskId) }] : []),
            ...(!isUnseen && onMarkUnread ? [{ label: 'Mark as Unread', icon: '●', onClick: () => onMarkUnread(taskId) }] : []),
            { label: 'Rename', icon: '✏️', onClick: () => {
                setRenameTarget({ taskId, title: (task as any)?.customTitle || '' });
                closeContextMenu();
            }},
            ...(contextMenu.groupFolder
                ? buildGroupMoveToFolderItems(contextMenu.groupFolder)
                : buildMoveToFolderItems([taskId])),
            ...(isArchived && onUnarchiveChat ? [{ label: 'Unarchive', icon: '📤', onClick: () => onUnarchiveChat(taskId) }] : []),
            ...(!isArchived && onArchiveChat ? [{ label: 'Archive', icon: '📦', onClick: () => onArchiveChat(taskId) }] : []),
            { label: '', icon: '', separator: true, onClick: () => {} },
            { label: 'Delete chat', icon: '🗑', onClick: () => handleDeleteChat(taskId) },
        ];
    }
    const queuedIndex = queued.findIndex(t => t.id === taskId);
    const task = queued[queuedIndex];
    const isFrozen = task?.frozen;
    const isHeld = isAutopilotPaused && task?.payload?.mode === 'autopilot' && !task?.admitted;
    const isAdmitted = isAutopilotPaused && task?.payload?.mode === 'autopilot' && !!task?.admitted;
    return [
        ...(queuedIndex > 0 ? [{ label: 'Move Up', icon: '▲', onClick: () => handleMoveUp(taskId) }] : []),
        { label: 'Move to Top', icon: '⏬', onClick: () => handleMoveToTop(taskId) },
        { label: '', icon: '', separator: true, onClick: () => {} },
        ...(isHeld ? [{ label: 'Schedule Immediately', icon: '🚀', onClick: () => handleAdmit(taskId) }] : []),
        ...(isAdmitted ? [{ label: 'Cancel Scheduling', icon: '🚫', onClick: () => handleUnadmit(taskId) }] : []),
        ...((isHeld || isAdmitted) ? [{ label: '', icon: '', separator: true, onClick: () => {} }] : []),
        { label: 'Copy metadata', icon: '📋', onClick: () => {
            if (task) void copyToClipboard(formatMetadataText(task));
            closeContextMenu();
        }},
        ...(isFrozen
            ? [{ label: 'Unfreeze', icon: '▶', onClick: () => handleUnfreeze(taskId) }]
            : [
                { label: 'Freeze', icon: '❄', onClick: () => handleFreeze(taskId) },
                {
                    label: 'Freeze for…',
                    icon: '⏳',
                    onClick: () => { /* submenu parent */ },
                    children: FREEZE_DURATION_PRESETS.map(hours => ({
                        label: `${hours}h`,
                        icon: '❄',
                        onClick: () => { void handleFreeze(taskId, hours); },
                    })),
                },
            ]),
        { label: 'Cancel', icon: '✕', onClick: () => handleCancel(taskId) },
    ];
}
