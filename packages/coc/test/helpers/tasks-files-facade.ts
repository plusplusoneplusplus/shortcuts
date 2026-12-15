/**
 * Test-only copy of the dashboard's task files client (src/react/tasks/tasksRpc.ts in
 * coc-dashboard), for server suites written against the old task routes.
 *
 * The REST tasks client's calls (`client.tasks.getTree`, `getContent`,
 * `writeContent`, `create`, `update`, `move`, `archive`, settings... in
 * coc-client) over FileService with a TASKS root and SettingService's
 * WORKSPACE `tasks.*` keys, keeping the REST answers: the nested task tree
 * (folders, document groups, single and context documents), mtimes as
 * numbers. Lets the dashboard move onto the RPC without changing its task
 * shapes. Browser-safe.
 *
 * Undo of an archive is kept by the facade (the last archive it made per
 * repo), not on the server.
 */
import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { fromJson, toJson, type JsonValue } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { RootKind, SettingScopeKind, type File, type FileService, type SettingService } from '@plusplusoneplusplus/coc-api';

export interface TasksDocument {
    baseName: string;
    docType?: string;
    fileName: string;
    filePath: string;
    modifiedTime?: string;
    isArchived: boolean;
    relativePath?: string;
    status?: string;
    taskRootPath?: string;
}

export interface TasksDocumentGroup {
    baseName: string;
    documents: TasksDocument[];
    isArchived: boolean;
    latestModifiedTime?: string;
}

export interface TasksFolder {
    name: string;
    folderPath: string;
    relativePath: string;
    isArchived: boolean;
    children: TasksFolder[];
    tasks: never[];
    documentGroups: TasksDocumentGroup[];
    singleDocuments: TasksDocument[];
    contextDocuments: TasksDocument[];
    taskRootPath?: string;
}

/** A save based on a stale mtime; carries the file as it is now (the old REST 409 body). */
export class TasksConflict extends Error {
    readonly status = 409;
    readonly reason = 'mtime_mismatch';
    constructor(readonly currentMtime: number, readonly currentContent: string) {
        super('conflict');
        this.name = 'TasksConflict';
    }
}

const mtimeOf = (f: File | undefined) => (f?.revision ? Number(f.revision) : 0);
const iso = (f: File) => (f.updatedAt ? timestampDate(f.updatedAt).toISOString() : undefined);
const nameOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/** Rebuilds the nested task tree from a TASKS root's pre-order listing (File.task.depth). */
export function tasksTreeOf(files: readonly File[]): TasksFolder | null {
    const stack: TasksFolder[] = [];
    let root: TasksFolder | null = null;
    for (const f of files) {
        const t = f.task;
        if (!t) {continue;}
        if (f.isDir) {
            const folder: TasksFolder = {
                name: f.name, folderPath: t.absolutePath, relativePath: t.relativePath, isArchived: t.archived,
                children: [], tasks: [], documentGroups: [], singleDocuments: [], contextDocuments: [],
                ...(t.taskRootPath ? { taskRootPath: t.taskRootPath } : {}),
            };
            stack.length = t.depth;
            if (t.depth === 0) {root = folder;} else {stack[t.depth - 1]?.children.push(folder);}
            stack[t.depth] = folder;
            continue;
        }
        const parent = stack[t.depth - 1];
        if (!parent) {continue;}
        const doc: TasksDocument = {
            baseName: t.baseName, fileName: f.name, filePath: t.absolutePath, isArchived: t.archived,
            ...(t.docType ? { docType: t.docType } : {}),
            ...(t.relativePath ? { relativePath: t.relativePath } : {}),
            ...(t.status ? { status: t.status } : {}),
            ...(t.taskRootPath ? { taskRootPath: t.taskRootPath } : {}),
            ...(iso(f) ? { modifiedTime: iso(f) } : {}),
        };
        if (t.context) {parent.contextDocuments.push(doc);} else if (!t.grouped) {parent.singleDocuments.push(doc);} else {
            let group = parent.documentGroups.find(g => g.baseName === t.baseName);
            if (!group) {
                group = { baseName: t.baseName, documents: [], isArchived: t.archived };
                parent.documentGroups.push(group);
            }
            group.documents.push(doc);
            if (doc.modifiedTime && (!group.latestModifiedTime || doc.modifiedTime > group.latestModifiedTime)) {
                group.latestModifiedTime = doc.modifiedTime;
            }
        }
    }
    return root;
}

/** Drops archived folders and documents (the tree's `showArchived: false` view). */
function withoutArchived(folder: TasksFolder): TasksFolder {
    return {
        ...folder,
        children: folder.children.filter(c => !c.isArchived).map(withoutArchived),
        documentGroups: folder.documentGroups.filter(g => !g.isArchived),
        singleDocuments: folder.singleDocuments.filter(d => !d.isArchived),
    };
}

export interface TasksCreateRequest { name: string; type?: 'folder' | 'file'; folder?: string; parent?: string; docType?: string }
export interface TasksUpdateRequest { path: string; newName?: string; status?: string }
export interface TasksMoveRequest { sourcePath: string; destinationFolder: string; destinationWorkspaceId?: string }
export interface TasksArchiveRequest { path: string; action: 'archive' | 'unarchive'; folderPath?: string }
export interface TasksWriteRequest { path: string; content: string; expectedMtime?: number; folderPath?: string }

const join = (folder: string | undefined, name: string) => (folder ? `${folder.replace(/\/+$/, '')}/${name}` : name);

/** The last archive per repo, for undo (shared by every facade in this page). */
const lastArchive = new Map<string, { root?: string; archivedPath: string; originalPath: string; type: 'file' | 'folder'; timestamp: string }>();

export function createTasksFilesFacade(files: Client<typeof FileService>, settings: Client<typeof SettingService>) {
    const root = (ws: string, name?: string) => ({ kind: RootKind.TASKS, id: ws, name: name ?? '' });
    const workspace = (ws: string) => ({ kind: SettingScopeKind.WORKSPACE, id: ws });

    const update = async (ws: string, path: string, mask: string[], file: Record<string, unknown>, name?: string) =>
        (await files.updateFile({ root: root(ws, name), path, file, updateMask: { paths: mask } })).file;

    const facade = {
        async getTree(ws: string, options?: { showArchived?: boolean }): Promise<TasksFolder | null> {
            const res = await files.listFiles({ root: root(ws), recursive: true });
            const tree = tasksTreeOf(res.files);
            return tree && !options?.showArchived ? withoutArchived(tree) : tree;
        },

        async getSettings(ws: string) {
            const res = await settings.getSettings({ scope: workspace(ws), keys: ['tasks.folderPaths', 'tasks.hasDefaultFolderPaths', 'tasks.rootPath'] });
            const value = (k: string): JsonValue | undefined => (res.values[k] ? toJson(ValueSchema, res.values[k]) : undefined);
            const rootPath = String(value('tasks.rootPath') ?? '');
            const folderPaths = value('tasks.folderPaths');
            return {
                folderPath: rootPath,
                taskRootPath: rootPath,
                folderPaths: Array.isArray(folderPaths) ? folderPaths.filter((p): p is string => typeof p === 'string') : [],
                hasDefaultFolderPaths: value('tasks.hasDefaultFolderPaths') === true,
            };
        },

        async updateSettings(ws: string, update: { folderPaths: readonly string[] }) {
            const res = await settings.updateSettings({
                scope: workspace(ws),
                values: { 'tasks.folderPaths': fromJson(ValueSchema, [...update.folderPaths]) },
            });
            const saved = res.values['tasks.folderPaths'] ? toJson(ValueSchema, res.values['tasks.folderPaths']) : [];
            return { folderPaths: Array.isArray(saved) ? saved.filter((p): p is string => typeof p === 'string') : [] };
        },

        async create(ws: string, req: TasksCreateRequest) {
            const name = req.name.trim();
            if (req.type === 'folder') {
                const res = await files.createFile({ root: root(ws), path: join(req.parent, name), isDir: true });
                return { path: res.file?.path ?? join(req.parent, name), name, type: 'folder' as const };
            }
            const fileName = req.docType ? `${name}.${req.docType}.md` : `${name}.md`;
            const res = await files.createFile({ root: root(ws), path: join(req.folder, fileName) });
            return { path: res.file?.path ?? join(req.folder, fileName), name, type: 'file' as const };
        },

        async update(ws: string, req: TasksUpdateRequest) {
            if (req.status !== undefined) {
                await update(ws, req.path, ['task.status'], { task: { status: req.status } });
                return { path: req.path, status: req.status };
            }
            const renamed = await update(ws, req.path, ['name'], { name: req.newName ?? '' });
            // The new name as the server stored it (double quotes become single quotes).
            return { path: renamed?.path ?? req.path, name: (req.newName ?? '').trim().replace(/"/g, "'") };
        },

        rename(ws: string, path: string, newName: string) {
            return facade.update(ws, { path, newName });
        },

        updateStatus(ws: string, path: string, status: string) {
            return facade.update(ws, { path, status });
        },

        async delete(ws: string, req: { path: string; folderPath?: string }): Promise<void> {
            await files.deleteFile({ root: root(ws, req.folderPath), path: req.path });
        },

        async move(ws: string, req: TasksMoveRequest) {
            const moved = (await files.updateFile({
                root: root(ws), path: req.sourcePath,
                file: { path: join(req.destinationFolder, nameOf(req.sourcePath)) },
                updateMask: { paths: ['path'] },
                ...(req.destinationWorkspaceId ? { destinationRoot: root(req.destinationWorkspaceId) } : {}),
            })).file;
            return { path: moved?.path ?? '', name: moved?.name ?? '' };
        },

        async archive(ws: string, req: TasksArchiveRequest) {
            const archived = req.action === 'archive';
            const done = await update(ws, req.path, ['task.archived'], { task: { archived } }, req.folderPath);
            const path = done?.path ?? req.path;
            if (archived) {
                lastArchive.set(ws, {
                    root: req.folderPath, archivedPath: path, originalPath: req.path, timestamp: new Date().toISOString(),
                    type: /\.md$/i.test(req.path) ? 'file' : 'folder',
                });
            } else {
                lastArchive.delete(ws);
            }
            return { path };
        },

        async getUndoArchiveStatus(ws: string) {
            const last = lastArchive.get(ws);
            return last
                ? { available: true, record: { type: last.type, originalPath: last.originalPath, timestamp: last.timestamp } }
                : { available: false };
        },

        async undoArchive(ws: string) {
            const last = lastArchive.get(ws);
            if (!last) {throw new ConnectError('Nothing to undo', Code.NotFound);}
            const done = await update(ws, last.archivedPath, ['task.archived'], { task: { archived: false } }, last.root);
            lastArchive.delete(ws);
            return { success: true, restoredPath: done?.path ?? last.originalPath };
        },

        async getContent(ws: string, path: string, options?: { folder?: string }) {
            const res = await files.getFile({ root: root(ws, options?.folder), path });
            return { content: res.content, path, mtime: mtimeOf(res.file) };
        },

        /** Writes a file; with `expectedMtime`, a changed file throws {@link TasksConflict}. */
        async writeContent(ws: string, req: TasksWriteRequest) {
            try {
                const res = await files.updateFile({
                    root: root(ws, req.folderPath), path: req.path, content: req.content, updateMask: { paths: ['content'] },
                    baseRevision: req.expectedMtime === undefined ? '' : String(req.expectedMtime),
                });
                return { path: req.path, updated: true, mtime: mtimeOf(res.file) };
            } catch (err) {
                if (err instanceof ConnectError && err.code === Code.Aborted) {
                    const now = await files.getFile({ root: root(ws, req.folderPath), path: req.path });
                    throw new TasksConflict(mtimeOf(now.file), now.content);
                }
                throw err;
            }
        },
    };
    return facade;
}

export type TasksFilesFacade = ReturnType<typeof createTasksFilesFacade>;
