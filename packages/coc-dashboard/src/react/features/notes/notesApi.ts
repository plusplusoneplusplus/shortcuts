/**
 * notesApi - compatibility wrappers over the typed CoC notes client.
 */

import {
    CocApiError,
    type CocClient,
    type CreateNoteNodeResponse,
    type CreateNoteWithAIResponse,
    type NoteContentResponse,
    type NoteFileContentAtRevisionResponse,
    type NoteFileLogResponse,
    type NoteFilePreviewResponse,
    type NoteNodeType,
    type NoteSearchResponse,
    type NoteTreeNode,
    type NoteTreeResponse,
    type NotesGitAutoCommitStatus,
    type NotesRootEntry,
    type NotesRootsResponse,
    type NotesGitCommitResponse,
    type NotesGitDiff,
    type NotesGitLogResponse,
    type NotesGitStatus,
    type NotesGitSyncResponse,
    type RenameNoteNodeResponse,
    type ReorderNotesResponse,
    type RestoreNoteVersionResponse,
    type SaveNoteCheckpointResponse,
    type SaveNoteContentResponse,
    type TextAnchor,
    type UploadNoteImageResponse,
} from '@plusplusoneplusplus/coc-client';
import { translateSpaCocClientError } from '../../api/cocClient';
import { notesGit } from '../../api/notesGit';
import { getCocClientForWorkspace } from '../../repos/cloneRegistry';
import { isCommitChatLensEnabled } from '../../utils/config';

const INHERITED_LENS_CHAT_MODE = {
    inherited: true,
    source: 'features.commitChatLens',
} as const;

export type {
    CreateNoteNodeResponse,
    RenameNoteNodeResponse,
    NoteSearchMatch,
    NoteSearchResponse,
    NoteSearchResult,
    NotesRootEntry,
    NotesRootsResponse,
    NoteTreeNode,
    NoteTreeResponse,
    TextAnchor,
} from '@plusplusoneplusplus/coc-client';

async function withSpaErrors<T>(request: Promise<T>): Promise<T> {
    try {
        return await request;
    } catch (error) {
        translateSpaCocClientError(error);
    }
}

async function withConflictError<T>(request: Promise<T>): Promise<T> {
    try {
        return await request;
    } catch (error) {
        if (error instanceof CocApiError && error.status === 409) {
            const body = error.body && typeof error.body === 'object'
                ? error.body as Record<string, unknown>
                : {};
            throw Object.assign(new Error('conflict'), { status: 409, ...body });
        }
        translateSpaCocClientError(error);
    }
}

/**
 * Notes domain client for a workspace, routed to the workspace's clone (AC-07):
 * remote clones hit their server, local clones the default origin.
 */
/** Notes calls aimed at the clone-aware client `client(wsId)` returns; notes git goes over `GitService`. */
export const createNotesApi = (client: (wsId: string) => CocClient) => {
    const notesClient = (wsId: string) => client(wsId).notes;
    const git = (wsId: string) => notesGit(client(wsId));
    return {
        getTree(wsId: string, root?: string): Promise<NoteTreeResponse> {
            return withSpaErrors(notesClient(wsId).getTree(wsId, root));
        },

        listRoots(wsId: string): Promise<NotesRootsResponse> {
            return withSpaErrors(notesClient(wsId).listRoots(wsId));
        },

        addRoot(wsId: string, rootPath: string): Promise<NotesRootEntry> {
            return withSpaErrors(notesClient(wsId).addRoot(wsId, rootPath));
        },

        removeRoot(wsId: string, rootPath: string): Promise<{ removed: string }> {
            return withSpaErrors(notesClient(wsId).removeRoot(wsId, rootPath));
        },

        getContent(wsId: string, notePath: string, root?: string): Promise<NoteContentResponse> {
            return withSpaErrors(notesClient(wsId).getContent(wsId, notePath, root));
        },

        saveContent(wsId: string, notePath: string, content: string, expectedMtime?: number, root?: string): Promise<SaveNoteContentResponse> {
            return withConflictError(notesClient(wsId).saveContent(wsId, notePath, content, expectedMtime, root));
        },

        createNode(wsId: string, nodePath: string, type: NoteNodeType, root?: string): Promise<CreateNoteNodeResponse> {
            return withSpaErrors(notesClient(wsId).createNode(wsId, nodePath, type, root));
        },

        renameNode(wsId: string, oldPath: string, newPath: string, root?: string): Promise<RenameNoteNodeResponse> {
            return withSpaErrors(notesClient(wsId).renameNode(wsId, oldPath, newPath, root));
        },

        deleteNode(wsId: string, nodePath: string, root?: string): Promise<void> {
            return withSpaErrors(notesClient(wsId).deleteNode(wsId, nodePath, root));
        },

        reorder(wsId: string, parentPath: string, order: string[], root?: string): Promise<ReorderNotesResponse> {
            return withSpaErrors(notesClient(wsId).reorder(wsId, parentPath, order, root));
        },

        search(wsId: string, query: string, root?: string): Promise<NoteSearchResponse> {
            return withSpaErrors(notesClient(wsId).search(wsId, query, root));
        },

        uploadImage(wsId: string, fileName: string, data: string, root?: string): Promise<UploadNoteImageResponse> {
            return withSpaErrors(notesClient(wsId).uploadImage(wsId, fileName, data, root));
        },

        getFilePreview(wsId: string, filePath: string): Promise<NoteFilePreviewResponse> {
            return withSpaErrors(notesClient(wsId).previewFile(wsId, filePath));
        },

        createWithAI(wsId: string, prompt: string, chatTaskId?: string): Promise<CreateNoteWithAIResponse> {
            return withSpaErrors(notesClient(wsId).createWithAI(
                wsId,
                prompt,
                chatTaskId,
                isCommitChatLensEnabled() ? INHERITED_LENS_CHAT_MODE : undefined,
            ));
        },

        initializeGit(wsId: string): Promise<{ initialized: boolean }> {
            return withSpaErrors(git(wsId).initializeGit(wsId));
        },

        deinitGit(wsId: string): Promise<{ deinitialized: boolean }> {
            return withSpaErrors(git(wsId).deinitializeGit(wsId));
        },

        resetGitFromOrigin(wsId: string): Promise<{ reset: boolean; branch: string }> {
            return withSpaErrors(git(wsId).resetFromOrigin(wsId));
        },

        syncGit(wsId: string): Promise<NotesGitSyncResponse> {
            return withSpaErrors(git(wsId).syncGit(wsId));
        },

        getGitStatus(wsId: string): Promise<NotesGitStatus> {
            return withSpaErrors(git(wsId).getGitStatus(wsId));
        },

        getGitLog(wsId: string, limit?: number, offset?: number): Promise<NotesGitLogResponse> {
            return withSpaErrors(git(wsId).getGitLog(wsId, { limit, offset }));
        },

        getGitDiff(wsId: string, hash?: string): Promise<NotesGitDiff> {
            return withSpaErrors(git(wsId).getGitDiff(wsId, hash));
        },

        commitGit(wsId: string, message?: string): Promise<NotesGitCommitResponse> {
            return withSpaErrors(git(wsId).commitGit(wsId, message));
        },

        getAutoCommitStatus(wsId: string): Promise<NotesGitAutoCommitStatus> {
            return withSpaErrors(notesClient(wsId).getAutoCommitStatus(wsId));
        },

        enableAutoCommit(wsId: string, intervalMs?: number): Promise<{ enabled: boolean; intervalMs: number }> {
            return withSpaErrors(notesClient(wsId).enableAutoCommit(wsId, intervalMs));
        },

        disableAutoCommit(wsId: string): Promise<{ deleted: boolean }> {
            return withSpaErrors(notesClient(wsId).disableAutoCommit(wsId));
        },

        updateAutoCommitInterval(wsId: string, intervalMs: number): Promise<{ enabled: boolean; intervalMs: number }> {
            return withSpaErrors(notesClient(wsId).updateAutoCommitInterval(wsId, intervalMs));
        },

        getFileLog(wsId: string, notePath: string, limit = 50): Promise<NoteFileLogResponse> {
            return withSpaErrors(git(wsId).getFileLog(wsId, notePath, limit));
        },

        getFileContentAtRevision(wsId: string, hash: string, notePath: string): Promise<NoteFileContentAtRevisionResponse> {
            return withSpaErrors(git(wsId).getFileContentAtRevision(wsId, hash, notePath));
        },

        saveCheckpoint(wsId: string, notePath: string, name: string): Promise<SaveNoteCheckpointResponse> {
            return withSpaErrors(git(wsId).saveCheckpoint(wsId, notePath, name));
        },

        restoreVersion(wsId: string, notePath: string, hash: string): Promise<RestoreNoteVersionResponse> {
            return withSpaErrors(git(wsId).restoreVersion(wsId, notePath, hash));
        },
    };
};

export const notesApi = createNotesApi(getCocClientForWorkspace);
