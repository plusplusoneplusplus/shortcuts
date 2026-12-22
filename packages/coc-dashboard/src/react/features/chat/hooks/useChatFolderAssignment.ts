/**
 * useChatFolderAssignment — filing rows into (and out of) chat folders from the row context menu.
 *
 * Membership is a property of the process, so a move is a write against the process endpoints, not against the
 * folder.
 */
import { useCallback, useRef } from 'react';
import { chatTargetForWorkspace, setChatsFolder } from '../../../api/chatUpdates';
import { resolveMoveTargets } from '../chat-folder-assignment';
import { tr } from '../../../../i18n';

export interface UseChatFolderAssignmentOptions {
    /** The workspace the rows belong to; routes the write at its clone's server. */
    workspaceId: string | undefined;
    /** `processId -> folderId` for the rows currently on screen. */
    folderIdByProcess: ReadonlyMap<string, string>;
    /** Patch the membership map so the move shows before the refetch. */
    onProcessFoldersChanged?: (processIds: string[], folderId: string | null) => void;
    /** Surfaces failures; the list itself never blanks on an error. */
    onError?: (message: string) => void;
}

export interface UseChatFolderAssignmentResult {
    /** File every id into `folderId`, or unfile them all with `null`. */
    moveToFolder: (ids: readonly string[], folderId: string | null) => Promise<void>;
}

export function useChatFolderAssignment(
    options: UseChatFolderAssignmentOptions,
): UseChatFolderAssignmentResult {
    const { workspaceId, folderIdByProcess, onProcessFoldersChanged, onError } = options;
    // Read membership at click time, not render time — a background refresh
    // between opening the menu and picking a folder must not stale the diff.
    const folderIdByProcessRef = useRef(folderIdByProcess);
    folderIdByProcessRef.current = folderIdByProcess;

    const moveToFolder = useCallback(async (ids: readonly string[], folderId: string | null): Promise<void> => {
        const before = folderIdByProcessRef.current;
        const targets = resolveMoveTargets(ids, before, folderId);
        if (targets.length === 0) {return;}
        // Snapshot the prior placement so a failed write can be rolled back
        // row by row rather than left showing a move that never landed.
        const previous = targets.map(id => ({ id, folderId: before.get(id) ?? null }));

        onProcessFoldersChanged?.(targets, folderId);
        try {
            await setChatsFolder(targets, folderId, chatTargetForWorkspace(workspaceId));
        } catch {
            for (const entry of previous) {
                onProcessFoldersChanged?.([entry.id], entry.folderId);
            }
            onError?.(folderId === null ? tr('chat.couldNotRemoveFromFolder') : tr('chat.couldNotMoveToFolder'));
        }
    }, [workspaceId, onProcessFoldersChanged, onError]);

    return { moveToFolder };
}
