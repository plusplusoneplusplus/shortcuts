/**
 * TasksNoteEditorIO — NoteEditorIO adapter backed by the tasks content API.
 *
 * Allows the shared NoteEditor component to edit task/plan files
 * (served by the tasks REST API) instead of notes files.
 *
 * Image upload and serving reuse the notes image endpoint (V1 decision):
 * plan-file images are stored under the notes `.attachments/` directory.
 *
 * Every call is routed through the clone registry by `workspaceId` so a REMOTE
 * workspace's task file is read/written on its own server; local ids resolve to
 * the default page-origin client, unchanged.
 */

import { rawFilePath } from '@plusplusoneplusplus/coc-shared/coc';
import { notesFiles } from '../features/notes/notesFiles';
import { CocApiError } from '../api/coc-client';
import { translateSpaCocClientError } from '../api/cocClient';
import { getCocClientForWorkspace, remoteCloneApiBase } from '../repos/cloneRegistry';
import { type NoteEditorIO } from '../features/notes/editor/NoteEditorIO';
import { workspacePreviewClient, workspaceFileApiBase } from '../shared/file-viewer/workspacePreview';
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
 * Create a NoteEditorIO that reads/writes task content via the tasks API.
 *
 * Call once per editor mount (or memoize at the component level) —
 * the returned object is stateless so sharing is fine.
 */
export function createTasksNoteEditorIO(routingRef?: string | null): NoteEditorIO {
    const client = (workspaceId: string) => routingRef === undefined
        ? getCocClientForWorkspace(workspaceId) : workspacePreviewClient(workspaceId, routingRef);
    const apiBase = (workspaceId: string) => routingRef === undefined
        ? imageApiBase(workspaceId) : workspaceFileApiBase(workspaceId, routingRef);
    return {
        async loadContent(workspaceId, path, root?) {
            const res = await withSpaErrors(
                tasksFiles(client(workspaceId)).getContent(workspaceId, path, root ? { folder: root } : undefined),
            );
            return { content: res.content, path: res.path, mtime: res.mtime };
        },

        async saveContent(workspaceId, path, markdown, expectedMtime?, root?) {
            const res = await withConflictError(
                tasksFiles(client(workspaceId)).writeContent(workspaceId, {
                    path,
                    content: markdown,
                    expectedMtime,
                    ...(root ? { folderPath: root } : {}),
                }),
            );
            return { path: res.path, updated: res.updated, mtime: res.mtime };
        },

        async uploadImage(workspaceId, _fileName, dataUrl) {
            // Images land in the default notes root's .attachments/.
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
