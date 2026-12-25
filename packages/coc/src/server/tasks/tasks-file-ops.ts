/**
 * One repo's task folders (its own task root plus the folders its task
 * settings add): the tree that task counts read, and the `tasks.folderPaths`
 * workspace setting. The rules are coc-native's {@link TaskFiles}; this looks
 * up the workspace, caches the tree and tells the dashboard about settings
 * changes.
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
    async function workspace(id: string): Promise<WorkspaceInfo> {
        const ws = (await store.getWorkspaces()).find(w => w.id === id);
        if (!ws) {throw new TaskOpError('Workspace not found', 404);}
        return ws;
    }
    const repo = (ws: WorkspaceInfo): TaskRepoRequest =>
        ({ dataDir, workspaceId: ws.id, rootPath: ws.rootPath, trustedDirs: TRUSTED_READ_ONLY_DIRS });
    const files = async (id: string) => new TaskFiles(repo(await workspace(id)));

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
        settings: async id => (await files(id)).settings(),
        async setFolderPaths(id, folderPaths) {
            await (await files(id)).saveFolderPaths(folderPaths);
            foldersChanged(id);
            return (await (await files(id)).settings()).folderPaths;
        },
        foldersChanged,
    };
}
