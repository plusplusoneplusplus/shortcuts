/**
 * WorkspaceFileNoteEditorIO — NoteEditorIO adapter for arbitrary workspace files.
 *
 * Used by the floating markdown dialog and pop-out shell when a chat-clicked
 * file lives outside `.vscode/tasks/`. Loads via the workspace file-preview
 * endpoint and saves via the tasks content endpoint (which now accepts
 * workspace-relative `.md` files as a fallback).
 *
 * Image upload and serving reuse the notes image endpoint, matching
 * `TasksNoteEditorIO`'s V1 decision: attachments land under the notes
 * `.attachments/` directory.
 *
 * Every call is routed through the clone registry by `workspaceId`, so editing a
 * file in a REMOTE workspace talks to that workspace's own server. Local ids
 * resolve to the default page-origin client, unchanged.
 */

import { rawFilePath } from '@plusplusoneplusplus/coc-shared/coc';
import { notesFiles } from '../features/notes/notesFiles';
import { CocApiError } from '../api/coc-client';
import { translateSpaCocClientError } from '../api/cocClient';
import { getCocClientForWorkspace, remoteCloneApiBase } from '../repos/cloneRegistry';
import { type NoteEditorIO } from '../features/notes/editor/NoteEditorIO';
import { workspacePreviewClient, workspaceFileApiBase } from '../shared/file-viewer/workspacePreview';
import { fetchFilePreview } from '../shared/file-viewer/fetchFilePreview';
import { extractContent } from '../features/chat/source-canvas/previewResponse';
import { tasksFiles } from '../api/tasksFiles';

async function withConflictError<T>(request: Promise<T>): Promise<T> {
    try {
        return await request;
    } catch (error) {
        if (error instanceof CocApiError && error.status === 409) {
            const body =
                error.body && typeof error.body === 'object'
                    ? (error.body as Record<string, unknown>)
                    : {};
            throw Object.assign(new Error('conflict'), { status: 409, ...body });
        }
        translateSpaCocClientError(error);
    }
}

async function withSpaErrors<T>(request: Promise<T>): Promise<T> {
    try {
        return await request;
    } catch (error) {
        translateSpaCocClientError(error);
    }
}

/**
 * REST base for an image URL: the clone's absolute base for a remote workspace,
 * else the relative `/api` the local flow has always used.
 */
function imageApiBase(workspaceId: string): string {
    return remoteCloneApiBase(workspaceId) ?? '/api';
}

/**
 * Create a NoteEditorIO that reads workspace-relative files via the
 * file-preview endpoint and writes them via the tasks content endpoint.
 */
export function createWorkspaceFileNoteEditorIO(routingRef?: string | null): NoteEditorIO {
    const client = (workspaceId: string) => routingRef === undefined
        ? getCocClientForWorkspace(workspaceId) : workspacePreviewClient(workspaceId, routingRef);
    const apiBase = (workspaceId: string) => routingRef === undefined
        ? imageApiBase(workspaceId) : workspaceFileApiBase(workspaceId, routingRef);
    return {
        async loadContent(workspaceId, path) {
            const res = await withSpaErrors(fetchFilePreview(client(workspaceId), workspaceId, path, { lines: 0 }));
            return { content: extractContent(res), path, mtime: res.mtimeMs };
        },

        async saveContent(workspaceId, path, markdown, expectedMtime?) {
            const res = await withConflictError(
                tasksFiles(client(workspaceId)).writeContent(workspaceId, {
                    path,
                    content: markdown,
                    expectedMtime,
                }),
            );
            return { path: res.path, updated: res.updated, mtime: res.mtime };
        },

        async uploadImage(workspaceId, _fileName, dataUrl) {
            const res = await withSpaErrors(
                notesFiles(client(workspaceId)).uploadAttachment(workspaceId, dataUrl),
            );
            return { path: res.path };
        },

        imageApiUrl(workspaceId, relativePath) {
            return `${apiBase(workspaceId)}${rawFilePath({ root: 'notes', id: workspaceId, path: relativePath })}`;
        },

        localImageApiUrl(workspaceId, absolutePath) {
            return `${apiBase(workspaceId)}${rawFilePath({ root: 'repo', id: workspaceId, path: absolutePath })}`;
        },
    };
}
