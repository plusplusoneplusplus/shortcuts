/**
 * Task plan files (tree, content, create, rename, status, move, archive,
 * delete, task folder settings) over `FileService` with a TASKS root and
 * SettingService's WORKSPACE `tasks.*` keys, aimed at the same server (and
 * through the same fetch) as the clone-aware `CocClient` the caller holds.
 *
 * `tasksFiles(client)` keeps the old tasks client's method names and answers
 * (`TaskFolder`, `TaskContentResponse`, ...) so the tasks UI keeps its result
 * handling. Connect errors throw as plain `Error`s with the server's message;
 * a stale save throws an `Error('conflict')` with `status: 409`,
 * `currentMtime` and `currentContent`, like the old REST 409.
 */

import { ConnectError } from '@connectrpc/connect';
import { FileService, SettingService, TasksConflict, createTasksFilesFacade } from '@plusplusoneplusplus/coc-api';
import type {
    ArchiveTaskRequest,
    ArchiveTaskResponse,
    CocClient,
    CreateTaskRequest,
    CreateTaskResponse,
    DeleteTaskRequest,
    MoveTaskRequest,
    MoveTaskResponse,
    TaskContentResponse,
    TaskFolder,
    TaskSettings,
    TaskSettingsUpdate,
    TaskTreeOptions,
    UndoArchiveResponse,
    UndoArchiveStatusResponse,
    UpdateTaskRequest,
    UpdateTaskResponse,
    WriteTaskContentRequest,
    WriteTaskContentResponse,
} from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';

async function call<T>(work: () => Promise<unknown>): Promise<T> {
    try {
        return await work() as T;
    } catch (error) {
        if (error instanceof TasksConflict) {
            throw Object.assign(new Error('conflict'), {
                status: 409, error: 'conflict', reason: error.reason, currentMtime: error.currentMtime, currentContent: error.currentContent,
            });
        }
        if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
        throw error;
    }
}

function targetOf(client: CocClient): { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

export function tasksFiles(client: CocClient) {
    const target = targetOf(client);
    let facade: ReturnType<typeof createTasksFilesFacade> | undefined;
    // Built on first use: components call tasksFiles(client) in render.
    const tasks = () => (facade ??= createTasksFilesFacade(createRpcClient(FileService, target), createRpcClient(SettingService, target)));
    return {
        getTree: (ws: string, options?: TaskTreeOptions): Promise<TaskFolder | null> => call(() => tasks().getTree(ws, options)),
        getSettings: (ws: string): Promise<TaskSettings> => call(() => tasks().getSettings(ws)),
        updateSettings: (ws: string, settings: TaskSettingsUpdate): Promise<TaskSettings> => call(() => tasks().updateSettings(ws, settings)),
        create: (ws: string, request: CreateTaskRequest): Promise<CreateTaskResponse> => call(() => tasks().create(ws, request)),
        update: (ws: string, request: UpdateTaskRequest): Promise<UpdateTaskResponse> => call(() => tasks().update(ws, request)),
        rename: (ws: string, path: string, newName: string): Promise<UpdateTaskResponse> => call(() => tasks().rename(ws, path, newName)),
        updateStatus: (ws: string, path: string, status: string): Promise<UpdateTaskResponse> => call(() => tasks().updateStatus(ws, path, status)),
        delete: (ws: string, request: DeleteTaskRequest): Promise<void> => call(() => tasks().delete(ws, request)),
        move: (ws: string, request: MoveTaskRequest): Promise<MoveTaskResponse> => call(() => tasks().move(ws, request)),
        archive: (ws: string, request: ArchiveTaskRequest): Promise<ArchiveTaskResponse> =>
            call(() => tasks().archive(ws, { ...request, action: request.action === 'unarchive' ? 'unarchive' : 'archive' })),
        getUndoArchiveStatus: (ws: string): Promise<UndoArchiveStatusResponse> => call(() => tasks().getUndoArchiveStatus(ws)),
        undoArchive: (ws: string): Promise<UndoArchiveResponse> => call(() => tasks().undoArchive(ws)),
        getContent: (ws: string, path: string, options?: { folder?: string }): Promise<TaskContentResponse> => call(() => tasks().getContent(ws, path, options)),
        writeContent: (ws: string, request: WriteTaskContentRequest): Promise<WriteTaskContentResponse> => call(() => tasks().writeContent(ws, request)),
    };
}

export type TasksFilesApi = ReturnType<typeof tasksFiles>;
