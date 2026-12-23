/**
 * Task plan file operations behind FileService's TASKS root and the
 * `tasks.folderPaths` workspace setting, for one repo's task folders (its own
 * task root plus the folders its task settings add). The file work and its
 * rules are coc-native's {@link TaskFiles}; this looks up the workspace,
 * caches the tree and tells the dashboard about settings changes.
 *
 * Errors throw {@link TaskOpError} with an HTTP-style status.
 */

import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { TaskFiles, TaskOpError, type TaskFolder, type TaskFolderSettings, type TaskRepoRequest } from '@plusplusoneplusplus/coc-native';
import { parseTaskStatusFrontmatter } from './task-yaml';
import { TaskCacheService, taskCache } from './task-cache';
import { TRUSTED_READ_ONLY_DIRS } from './tasks-handler-utils';

export interface TasksFileOps {
    /** The merged task tree of every task folder (archive folders included). */
    tree(workspaceId: string): Promise<TaskFolder>;
    /** Absolute path of a task folder: `root` ("" = the repo's task root) or a configured folder. */
    rootPath(workspaceId: string, root: string): Promise<string>;
    read(workspaceId: string, filePath: string, root: string): Promise<{ content: string; mtime: number }>;
    /** Writes an existing file; `expectedMtime` makes it fail with `TaskConflictError` when it changed. */
    write(workspaceId: string, filePath: string, content: string, expectedMtime: number | undefined, root: string): Promise<{ mtime: number }>;
    createFolder(workspaceId: string, parent: string, name: string): Promise<{ path: string; name: string }>;
    createTask(workspaceId: string, folder: string, name: string, docType?: string): Promise<{ path: string; name: string }>;
    rename(workspaceId: string, itemPath: string, newName: string): Promise<{ path: string; name: string }>;
    setStatus(workspaceId: string, itemPath: string, status: string): Promise<void>;
    remove(workspaceId: string, itemPath: string, root: string): Promise<void>;
    move(workspaceId: string, sourcePath: string, destinationFolder: string, destinationWorkspaceId?: string): Promise<{ path: string; name: string }>;
    archive(workspaceId: string, itemPath: string, archived: boolean, root: string): Promise<{ path: string }>;
    settings(workspaceId: string): Promise<TaskFolderSettings>;
    setFolderPaths(workspaceId: string, folderPaths: string[]): Promise<string[]>;
    /** The extra task folders were saved: drops the cached tree and refreshes the dashboard's. */
    foldersChanged(workspaceId: string): void;
}

export interface TasksFileOpsDeps {
    store: ProcessStore;
    dataDir: string;
    /** Called after the task settings change (the dashboard refreshes its tree). */
    onTasksChanged?: (workspaceId: string) => void;
}

export function createTasksFileOps({ store, dataDir, onTasksChanged }: TasksFileOpsDeps): TasksFileOps {
    async function workspace(id: string, missing = 'Workspace not found'): Promise<WorkspaceInfo> {
        const ws = (await store.getWorkspaces()).find(w => w.id === id);
        if (!ws) {throw new TaskOpError(missing, 404);}
        return ws;
    }
    const repo = (ws: WorkspaceInfo): TaskRepoRequest =>
        ({ dataDir, workspaceId: ws.id, rootPath: ws.rootPath, trustedDirs: TRUSTED_READ_ONLY_DIRS });
    const files = async (id: string) => new TaskFiles(repo(await workspace(id)));

    /** Runs a change to a workspace's tasks, then drops its cached tree. */
    async function change<T>(id: string, work: (files: TaskFiles) => Promise<T>): Promise<T> {
        const result = await work(await files(id));
        taskCache.invalidateWorkspace(id);
        return result;
    }

    function foldersChanged(id: string): void {
        taskCache.invalidateWorkspace(id);
        onTasksChanged?.(id);
    }

    return {
        async tree(id) {
            const ws = await workspace(id);
            const key = TaskCacheService.key(ws.id, ws.rootPath);
            const cached = taskCache.get<TaskFolder>(key);
            if (cached) {return cached;}
            const tree = await new TaskFiles(repo(ws)).tree(parseTaskStatusFrontmatter);
            taskCache.set(key, tree);
            return tree;
        },
        rootPath: async (id, root) => (await files(id)).rootPath(root),
        read: async (id, filePath, root) => (await files(id)).read(filePath, root),
        write: (id, filePath, content, expectedMtime, root) => change(id, f => f.write(filePath, content, expectedMtime, root)),
        createFolder: (id, parent, name) => change(id, f => f.createFolder(parent, name)),
        createTask: (id, folder, name, docType) => change(id, f => f.createTask(folder, name, docType)),
        rename: (id, itemPath, newName) => change(id, f => f.rename(itemPath, newName)),
        setStatus: (id, itemPath, status) => change(id, f => f.setStatus(itemPath, status)),
        remove: (id, itemPath, root) => change(id, f => f.remove(itemPath, root)),
        async move(id, sourcePath, destinationFolder, destinationId) {
            const other = destinationId && destinationId !== id
                ? repo(await workspace(destinationId, 'Destination workspace not found'))
                : undefined;
            const moved = await change(id, f => f.move(sourcePath, destinationFolder, other));
            if (other) {taskCache.invalidateWorkspace(other.workspaceId);}
            return moved;
        },
        archive: async (id, itemPath, archived, root) => ({ path: await change(id, f => f.archive(itemPath, archived, root)) }),
        settings: async id => (await files(id)).settings(),
        async setFolderPaths(id, folderPaths) {
            await (await files(id)).saveFolderPaths(folderPaths);
            foldersChanged(id);
            return (await (await files(id)).settings()).folderPaths;
        },
        foldersChanged,
    };
}
