/** The chat list's folders: the folder set, who is filed where, editing, filing and the folder menus. */

import React, { useState, useMemo, useCallback, useEffect, useRef, useContext } from 'react';
import type { ContextMenuItem } from '../../../tasks/comments/ContextMenu';
import { ToastContext } from '../../../contexts/ToastContext';
import { useChatFolders } from './useChatFolders';
import { useChatFolderMembership } from './useChatFolderMembership';
import { useGroupFolders } from './useGroupFolders';
import { folderNameExists } from '../chat-folder-mutations';
import { useChatFolderMutations } from './useChatFolderMutations';
import { useChatFolderAssignment } from './useChatFolderAssignment';
import { useChatFolderArchive } from './useChatFolderArchive';
import { canArchiveFolder } from '../chat-folder-archive';
import { anySelectionFiled, buildMoveToFolderLabel, shouldShowFolderFilter } from '../chat-folder-assignment';
import { CHAT_FOLDER_COLORS } from '@plusplusoneplusplus/coc-shared/coc';
import type { ChatFolderColor } from '@plusplusoneplusplus/coc-shared/coc';
import { getGroupFolderKey, type GroupFolderTarget } from '../group-folder-key';
import { collapseAllChatFolders, loadCollapsedChatFolderIds, toggleCollapsedChatFolder } from '../chat-folder-view-state';
import { tr } from '../../../../i18n';

interface UseChatListFoldersOptions {
    workspaceId?: string;
    pinnedChatIds: Set<string> | undefined;
    archivedChatIds: Set<string> | undefined;
    onArchiveChats: (taskIds: string[]) => void;
    onUnarchiveChats: (taskIds: string[]) => void;
}

export function useChatListFolders({ workspaceId, pinnedChatIds, archivedChatIds, onArchiveChats, onUnarchiveChats }: UseChatListFoldersOptions) {
    const toastCtx = useContext(ToastContext);

    const { folders: chatFolders, setFolders: setChatFolders, refresh: refreshChatFolders } = useChatFolders(workspaceId);
    /**
     * `processId -> folderId`, fetched workspace-scoped through the clone registry — the queue and history endpoints
     * that feed the list rows do not carry the field, and the global `appState.processes` index only ever holds
     * page-origin processes, so a remote SSH workspace's membership would read as empty from it. It is a field lookup
     * on the summaries, not a join against a folder-members endpoint.
     */
    const {
        folderIdByProcess,
        refresh: refreshFolderMembership,
        applyOverride: applyFolderMembershipOverride,
    } = useChatFolderMembership(workspaceId);
    /**
     * `"<type>:<groupId>" -> folderId` for whole chat *groups* — ralph sessions, spawned trees. Kept separate from
     * the per-chat map because a group is filed as a unit against a server-side sidecar keyed on the group, which is
     * what lets a child enqueued after the move inherit the folder with no extra write.
     */
    const {
        groupFolderMap,
        refresh: refreshGroupFolders,
        moveGroupToFolder,
    } = useGroupFolders(workspaceId, { onError: message => { toastCtx?.addToast?.(message, 'error'); } });
    const foldersById = useMemo(() => new Map(chatFolders.map(f => [f.id, f])), [chatFolders]);
    const [collapsedFolderIds, setCollapsedFolderIds] = useState<Set<string>>(() => loadCollapsedChatFolderIds(workspaceId));
    // Re-seed when the workspace changes; collapse state is per-workspace, like the folder set itself.
    useEffect(() => {
        setCollapsedFolderIds(loadCollapsedChatFolderIds(workspaceId));
    }, [workspaceId]);
    const toggleFolderCollapsed = useCallback((folderId: string) => {
        setCollapsedFolderIds(prev => toggleCollapsedChatFolder(workspaceId, prev, folderId));
    }, [workspaceId]);
    const [showFolders, setShowFolders] = useState(true);

    /**
     * The one seam every optimistic membership change goes through: layer the move onto the membership map so it is
     * visible before the next workspace-scoped summaries fetch reconciles it.
     */
    const handleProcessFoldersChanged = useCallback((processIds: string[], folderId: string | null) => {
        applyFolderMembershipOverride(processIds, folderId);
    }, [applyFolderMembershipOverride]);
    const handleFolderError = useCallback((message: string) => { toastCtx?.addToast?.(message, 'error'); }, [toastCtx]);
    /** Folders and membership reconcile together — a failed write rolls both back against the server. */
    const refreshChatFoldersAndMembership = useCallback(() => {
        refreshChatFolders();
        refreshFolderMembership();
        // Deleting a folder unfiles the groups keyed to it as well, so the
        // group map has to be re-read alongside the per-chat membership.
        refreshGroupFolders();
    }, [refreshChatFolders, refreshFolderMembership, refreshGroupFolders]);

    // ── Folder mutations (AC-05) ───────────────────────────────────────────
    // Create / rename / recolor / delete, with a single-level undo. The
    // inline-editing state lives in the hook so this renderer only wires it up.
    const chatFolderMutations = useChatFolderMutations({
        workspaceId,
        setFolders: setChatFolders,
        refresh: refreshChatFoldersAndMembership,
        folderIdByProcess,
        folders: chatFolders,
        // Undo re-files the remembered members into a brand-new folder id, so the process-summary index has to be
        // patched or the tree would keep pointing every restored row at the folder that no longer exists.
        onProcessFoldersChanged: handleProcessFoldersChanged,
        onError: handleFolderError,
    });

    // ── Folder archive (AC-09) ─────────────────────────────────────────────
    // Archiving is a chat preference, so membership rows are untouched and an
    // unarchived chat comes back to the folder it never left.
    const chatFolderArchive = useChatFolderArchive({
        folderIdByProcess,
        pinnedChatIds,
        archivedChatIds,
        archiveChats: onArchiveChats,
        unarchiveChats: onUnarchiveChats,
    });

    // ── Folder assignment (AC-06) ──────────────────────────────────────────
    const { moveToFolder } = useChatFolderAssignment({
        workspaceId,
        folderIdByProcess,
        onProcessFoldersChanged: handleProcessFoldersChanged,
        onError: handleFolderError,
    });
    /**
     * Rows waiting on "+ New folder…" — the submenu opens the same inline create row AC-05 already owns, and the ids
     * are filed once that row commits.
     */
    const pendingFileIdsRef = useRef<string[]>([]);
    /**
     * The group waiting on "+ New folder…". Kept apart from the id list because a group is filed with one write
     * against its own key, never as a batch over its children.
     */
    const pendingFileGroupRef = useRef<GroupFolderTarget | null>(null);
    const startCreateFolderAndFile = useCallback((ids: readonly string[]) => {
        pendingFileIdsRef.current = [...ids];
        pendingFileGroupRef.current = null;
        chatFolderMutations.startCreate();
    }, [chatFolderMutations]);
    const startCreateFolderAndFileGroup = useCallback((target: GroupFolderTarget) => {
        pendingFileIdsRef.current = [];
        pendingFileGroupRef.current = target;
        chatFolderMutations.startCreate();
    }, [chatFolderMutations]);
    const handleCommitFolderCreate = useCallback(async (name: string, color: ChatFolderColor) => {
        const ids = pendingFileIdsRef.current;
        const group = pendingFileGroupRef.current;
        pendingFileIdsRef.current = [];
        pendingFileGroupRef.current = null;
        const folder = await chatFolderMutations.commitCreate(name, color);
        if (!folder) {return;}
        if (group) {
            await moveGroupToFolder(group.type, group.groupId, folder.id);
        } else if (ids.length > 0) {
            await moveToFolder(ids, folder.id);
        }
    }, [chatFolderMutations, moveToFolder, moveGroupToFolder]);
    const handleCancelFolderCreate = useCallback(() => {
        pendingFileIdsRef.current = [];
        pendingFileGroupRef.current = null;
        chatFolderMutations.cancelCreate();
    }, [chatFolderMutations]);
    const isDuplicateFolderName = useCallback(
        (name: string, excludeId?: string) => folderNameExists(chatFolders, name, excludeId),
        [chatFolders],
    );
    const collapseAllFolders = useCallback(() => {
        setCollapsedFolderIds(collapseAllChatFolders(workspaceId, chatFolders.map(f => f.id)));
    }, [workspaceId, chatFolders]);

    /** The folder ⋯ menu. Kept apart from the chat-row menu: different subject, different items. */
    const [folderMenu, setFolderMenu] = useState<{ x: number; y: number; folderId: string } | null>(null);
    const openFolderMenu = useCallback((folderId: string, event: React.MouseEvent) => {
        setFolderMenu({ x: event.clientX, y: event.clientY, folderId });
    }, []);
    const closeFolderMenu = useCallback(() => setFolderMenu(null), []);
    const folderMenuItems = useMemo<ContextMenuItem[]>(() => {
        if (!folderMenu) {return [];}
        const folder = chatFolders.find(f => f.id === folderMenu.folderId);
        if (!folder) {return [];}
        return [
            {
                label: tr('chat.rename'),
                icon: '✏️',
                title: 'F2',
                onClick: () => chatFolderMutations.startRename(folder.id),
            },
            {
                label: tr('chat.folderColor'),
                icon: '🎨',
                onClick: () => { /* submenu parent */ },
                children: CHAT_FOLDER_COLORS.map(color => ({
                    label: color.charAt(0).toUpperCase() + color.slice(1),
                    icon: color === folder.color ? '●' : '○',
                    onClick: () => { void chatFolderMutations.recolorFolder(folder.id, color); },
                })),
            },
            {
                label: tr('chat.collapseAll'),
                icon: '⇱',
                onClick: collapseAllFolders,
            },
            { label: '', separator: true, onClick: () => {} },
            {
                // Disabled rather than hidden when there is nothing to archive:
                // an empty folder, or one holding only archived or pinned rows.
                label: tr('chat.archiveAllChats'),
                icon: '📥',
                disabled: !canArchiveFolder(chatFolderArchive.resolveTargets(folder.id)),
                title: tr('chat.movesEveryChatInThisFolder'),
                onClick: () => chatFolderArchive.requestArchiveAll(folder),
            },
            {
                label: tr('chat.deleteFolder'),
                icon: '🗑️',
                onClick: () => chatFolderMutations.requestDelete(folder.id, chatFolders),
            },
        ];
    }, [folderMenu, chatFolders, chatFolderMutations, chatFolderArchive, collapseAllFolders]);
    /** The "Move to folder ▸" block for the *row* context menu. */
    const buildMoveToFolderItems = useCallback((ids: readonly string[]): ContextMenuItem[] => {
        if (ids.length === 0) {return [];}
        const children: ContextMenuItem[] = [
            ...chatFolders.map(folder => ({
                label: folder.name,
                icon: '●',
                onClick: () => { void moveToFolder(ids, folder.id); },
            })),
            ...(chatFolders.length > 0 ? [{ label: '', separator: true, onClick: () => {} }] : []),
            {
                label: tr('chat.newFolder2'),
                // The escape hatch must survive any filter query, or a user who
                // typed a name that matches nothing would have no way to make it.
                keepOnFilter: true,
                onClick: () => startCreateFolderAndFile(ids),
            },
        ];
        return [
            {
                label: buildMoveToFolderLabel(ids.length),
                icon: '🗂️',
                filterable: shouldShowFolderFilter(chatFolders.length),
                filterPlaceholder: tr('chat.filterFolders'),
                children,
                onClick: () => { /* submenu parent */ },
            },
            // Mixed selections get the item as soon as ANY row is filed; it is a
            // plain action, not a toggle, so it never has to reflect a mix.
            ...(anySelectionFiled(ids, folderIdByProcess) ? [{
                label: tr('chat.removeFromFolder'),
                icon: '↩',
                onClick: () => { void moveToFolder(ids, null); },
            }] : []),
        ];
    }, [chatFolders, folderIdByProcess, moveToFolder, startCreateFolderAndFile]);
    /**
     * The same "Move to folder ▸" block for a whole *group* row. Files the group with one PATCH against
     * `"<type>:<groupId>"` instead of a batch over its children, which is what lets a child enqueued later inherit
     * the folder for free.
     */
    const buildGroupMoveToFolderItems = useCallback((target: GroupFolderTarget): ContextMenuItem[] => {
        const currentFolderId = groupFolderMap.get(getGroupFolderKey(target.type, target.groupId));
        const children: ContextMenuItem[] = [
            ...chatFolders.map(folder => ({
                label: folder.name,
                icon: '●',
                onClick: () => { void moveGroupToFolder(target.type, target.groupId, folder.id); },
            })),
            ...(chatFolders.length > 0 ? [{ label: '', separator: true, onClick: () => {} }] : []),
            {
                label: tr('chat.newFolder2'),
                keepOnFilter: true,
                onClick: () => startCreateFolderAndFileGroup(target),
            },
        ];
        return [
            {
                label: buildMoveToFolderLabel(1),
                icon: '🗂️',
                filterable: shouldShowFolderFilter(chatFolders.length),
                filterPlaceholder: tr('chat.filterFolders'),
                children,
                onClick: () => { /* submenu parent */ },
            },
            ...(currentFolderId ? [{
                label: tr('chat.removeFromFolder'),
                icon: '↩',
                onClick: () => { void moveGroupToFolder(target.type, target.groupId, null); },
            }] : []),
        ];
    }, [chatFolders, groupFolderMap, moveGroupToFolder, startCreateFolderAndFileGroup]);

    return {
        chatFolders, foldersById, folderIdByProcess, groupFolderMap,
        collapsedFolderIds, toggleFolderCollapsed, collapseAllFolders, showFolders, setShowFolders,
        chatFolderMutations, chatFolderArchive, moveToFolder, moveGroupToFolder,
        handleCommitFolderCreate, handleCancelFolderCreate, isDuplicateFolderName,
        folderMenu, openFolderMenu, closeFolderMenu, folderMenuItems,
        buildMoveToFolderItems, buildGroupMoveToFolderItems,
    };
}

export type ChatListFolders = ReturnType<typeof useChatListFolders>;
