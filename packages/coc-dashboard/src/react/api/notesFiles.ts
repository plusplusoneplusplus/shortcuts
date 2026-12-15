/**
 * Notes files (tree, content, create, rename, delete, order, search) over
 * `FileService` with a NOTES root, aimed at the same server (and through the
 * same fetch) as the clone-aware `CocClient` the caller holds.
 *
 * `notesFiles(client)` keeps the old notes client's method names and answers
 * (`NoteTreeResponse`, `NoteContentResponse`, ...) so the notes UI keeps its
 * result handling. Connect errors throw as plain `Error`s with the server's
 * message; a stale save throws an `Error('conflict')` with `status: 409`,
 * `currentMtime` and `currentContent`, like the old REST 409.
 */

import { ConnectError } from '@connectrpc/connect';
import { FileService, NotesConflict, createNotesFilesFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import type { CreateNoteNodeResponse, NoteChatBindingsResponse, NoteContentResponse, NoteFilePreviewResponse, NoteNodeType, NoteSearchResponse, NoteTreeResponse, NotesRootEntry, NotesRootsResponse, RenameNoteNodeResponse, ReorderNotesResponse, SaveNoteContentResponse, UploadNoteImageResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { targetOf } from './notesGit';
import { createRpcClient } from './rpc';

async function call<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof NotesConflict) {
            throw Object.assign(new Error('conflict'), {
                status: 409, reason: error.reason, currentMtime: error.currentMtime, currentContent: error.currentContent,
            });
        }
        if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
        throw error;
    }
}

export function notesFiles(client: CocClient) {
    const notes = createNotesFilesFacade(createRpcClient(FileService, targetOf(client)));
    return {
        getTree: (ws: string, root?: string): Promise<NoteTreeResponse> => call(() => notes.getTree(ws, root)),
        getContent: (ws: string, path: string, root?: string): Promise<NoteContentResponse> => call(() => notes.getContent(ws, path, root)),
        saveContent: (ws: string, path: string, content: string, expectedMtime?: number, root?: string): Promise<SaveNoteContentResponse> =>
            call(() => notes.saveContent(ws, path, content, expectedMtime, root)),
        createNode: (ws: string, path: string, type: NoteNodeType, root?: string): Promise<CreateNoteNodeResponse> =>
            call(() => notes.createNode(ws, path, type, root)),
        renameNode: (ws: string, oldPath: string, newPath: string, root?: string): Promise<RenameNoteNodeResponse> =>
            call(() => notes.renameNode(ws, oldPath, newPath, root)),
        deleteNode: (ws: string, path: string, root?: string): Promise<void> => call(() => notes.deleteNode(ws, path, root)),
        /** Stores an image or PDF `data:` URL in the root's attachment folder (FileService.CreateFile, binary). */
        uploadAttachment: (ws: string, dataUrl: string, root?: string): Promise<UploadNoteImageResponse> =>
            call(() => notes.uploadAttachment(ws, dataUrl, root)),
        reorder: (ws: string, parentPath: string, order: string[], root?: string): Promise<ReorderNotesResponse> =>
            call(() => notes.reorder(ws, parentPath, order, root)),
        search: (ws: string, query: string, root?: string): Promise<NoteSearchResponse> => call(() => notes.search(ws, query, root)),
        listRoots: (ws: string): Promise<NotesRootsResponse> => call(() => notes.listRoots(ws)),
        addRoot: (ws: string, rootPath: string): Promise<NotesRootEntry> => call(() => notes.addRoot(ws, rootPath)),
        removeRoot: (ws: string, rootPath: string): Promise<{ removed: string }> => call(() => notes.removeRoot(ws, rootPath)),
        previewFile: (ws: string, path: string): Promise<NoteFilePreviewResponse> => call(() => notes.filePreview(ws, path)),
        listChatBindings: (ws: string): Promise<NoteChatBindingsResponse> => call(() => notes.listChatBindings(ws)),
        setChatBindingByPath: (ws: string, notePath: string, taskId: string): Promise<void> =>
            call(async () => { await notes.setChatBinding(ws, notePath, taskId); }),
        deleteChatBindingByPath: (ws: string, notePath: string): Promise<void> => call(() => notes.deleteChatBinding(ws, notePath)),
    };
}
