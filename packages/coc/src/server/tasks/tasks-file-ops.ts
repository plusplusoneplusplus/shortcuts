/**
 * Task plan file operations behind FileService's TASKS root and the
 * `tasks.folderPaths` workspace setting: the merged task tree, read, write,
 * create, rename, status, delete, move (also to another repo), archive and
 * unarchive, for one repo's task folders (its own task root plus the folders
 * its task settings add).
 *
 * Errors throw {@link TaskOpError} with the HTTP-style status the old
 * `/api/workspaces/:id/tasks*` routes answered.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { isWithinDirectory } from '@plusplusoneplusplus/coc-native';
import { resolveCollision } from '../shared/fs-utils';
import { resolveAllTaskRoots, resolveTaskRoot } from '@plusplusoneplusplus/coc-native';
import { VALID_TASK_STATUSES, scanArchiveFolder, scanTaskHierarchy } from './task-yaml';
import { TaskCacheService, taskCache } from './task-cache';
import {
    copyRecursive, isWithinTrustedReadOnlyDir, mergeTaskFoldersAsVirtualRoot,
    readTasksSettings, resolveAndValidatePath, writeTasksSettings,
} from './tasks-handler-utils';
import type { TaskDocument, TaskFolder } from '@plusplusoneplusplus/coc-native';

/** A failed task operation, with the HTTP-style status the old route sent. */
export class TaskOpError extends Error {
    constructor(message: string, readonly statusCode: number) {
        super(message);
        this.name = 'TaskOpError';
    }
}

/** A write based on a stale mtime: the file as it is now. */
export class TaskConflictError extends TaskOpError {
    constructor(readonly currentMtime: number, readonly currentContent: string) {
        super('the file changed since it was read', 409);
        this.name = 'TaskConflictError';
    }
}

export interface TaskSettingsResult {
    /** Configured extra task folders (repo-relative or absolute). */
    folderPaths: string[];
    /** True when folderPaths is the `.vscode/tasks` default, not a saved setting. */
    hasDefaultFolderPaths: boolean;
    /** Absolute path of the repo's own task root. */
    taskRootPath: string;
}

export interface TasksFileOps {
    /** The merged task tree of every task folder (archive folders included). */
    tree(workspaceId: string): Promise<TaskFolder>;
    /** Absolute path of a task folder: `root` ("" = the repo's task root) or a configured folder. */
    rootPath(workspaceId: string, root: string): Promise<string>;
    read(workspaceId: string, filePath: string, root: string): Promise<{ content: string; mtime: number }>;
    /** Writes an existing file; `expectedMtime` makes it fail with {@link TaskConflictError} when it changed. */
    write(workspaceId: string, filePath: string, content: string, expectedMtime: number | undefined, root: string): Promise<{ mtime: number }>;
    createFolder(workspaceId: string, parent: string, name: string): Promise<{ path: string; name: string }>;
    createTask(workspaceId: string, folder: string, name: string, docType?: string): Promise<{ path: string; name: string }>;
    rename(workspaceId: string, itemPath: string, newName: string): Promise<{ path: string; name: string }>;
    setStatus(workspaceId: string, itemPath: string, status: string): Promise<void>;
    remove(workspaceId: string, itemPath: string, root: string): Promise<void>;
    move(workspaceId: string, sourcePath: string, destinationFolder: string, destinationWorkspaceId?: string): Promise<{ path: string; name: string }>;
    archive(workspaceId: string, itemPath: string, archived: boolean, root: string): Promise<{ path: string }>;
    settings(workspaceId: string): Promise<TaskSettingsResult>;
    setFolderPaths(workspaceId: string, folderPaths: string[]): Promise<string[]>;
}

export interface TasksFileOpsDeps {
    store: ProcessStore;
    dataDir: string;
    /** Called after the task settings change (the dashboard refreshes its tree). */
    onTasksChanged?: (workspaceId: string) => void;
}

const errno = (err: unknown) => (err as NodeJS.ErrnoException | undefined)?.code;
const messageOf = (err: unknown) => (err as Error | undefined)?.message || 'Unknown error';

/** Recursively set `taskRootPath` on every folder and document in a tree. */
function annotateTaskRootPath(folder: TaskFolder, rootPath: string): void {
    folder.taskRootPath = rootPath;
    for (const doc of folder.singleDocuments) {doc.taskRootPath = rootPath;}
    for (const group of folder.documentGroups) {
        for (const doc of group.documents) {doc.taskRootPath = rootPath;}
    }
    for (const doc of (folder.contextDocuments ?? []) as TaskDocument[]) {doc.taskRootPath = rootPath;}
    for (const child of folder.children) {annotateTaskRootPath(child, rootPath);}
}

export function createTasksFileOps(deps: TasksFileOpsDeps): TasksFileOps {
    const { store, dataDir } = deps;

    async function workspace(id: string): Promise<WorkspaceInfo> {
        const ws = (await store.getWorkspaces()).find(w => w.id === id);
        if (!ws) {throw new TaskOpError('Workspace not found', 404);}
        return ws;
    }
    const primaryRoot = (ws: WorkspaceInfo) => resolveTaskRoot({ dataDir, rootPath: ws.rootPath, workspaceId: ws.id }).absolutePath;
    const allRoots = async (ws: WorkspaceInfo) =>
        resolveAllTaskRoots({ dataDir, rootPath: ws.rootPath, workspaceId: ws.id }, (await readTasksSettings(dataDir, ws.id)).folderPaths);
    const changed = (ws: WorkspaceInfo) => taskCache.invalidateWorkspace(ws.id);

    /** A named task root must be the primary root or a configured one. */
    async function namedRoot(ws: WorkspaceInfo, root: string): Promise<string> {
        if (!root) {return primaryRoot(ws);}
        const match = (await allRoots(ws)).find(r => path.resolve(r.absolutePath) === path.resolve(root));
        if (!match) {throw new TaskOpError('Access denied: folderPath is not a configured task root', 403);}
        return match.absolutePath;
    }

    async function tree(workspaceId: string): Promise<TaskFolder> {
        const ws = await workspace(workspaceId);
        const fullCacheKey = `${TaskCacheService.key(ws.id, ws.rootPath)}:archive`;
        const cached = taskCache.get<TaskFolder>(fullCacheKey);
        if (cached) {return cached;}

        const scanFolder = async (folderPath: string) => {
            const hierarchy = await scanTaskHierarchy(folderPath);
            annotateTaskRootPath(hierarchy, folderPath);
            const archiveDir = path.join(folderPath, 'archive');
            try {
                if ((await fs.promises.stat(archiveDir)).isDirectory()) {
                    const archiveNode = await scanArchiveFolder(archiveDir);
                    annotateTaskRootPath(archiveNode, folderPath);
                    hierarchy.children = hierarchy.children || [];
                    hierarchy.children.push(archiveNode);
                }
            } catch { /* no archive folder */ }
            return hierarchy;
        };

        const settings = await readTasksSettings(dataDir, ws.id);
        let result: TaskFolder;
        if (settings.folderPaths.length > 0) {
            const scanned = await Promise.all((await allRoots(ws)).map(async (root) => {
                try {
                    if (!(await fs.promises.stat(root.absolutePath)).isDirectory()) {return null;}
                    return { folder: await scanFolder(root.absolutePath), label: root.label };
                } catch {
                    return null;
                }
            }));
            const valid = scanned.filter((s): s is NonNullable<typeof s> => s !== null);
            result = valid.length === 1 ? valid[0].folder : mergeTaskFoldersAsVirtualRoot(valid);
        } else {
            result = await scanFolder(primaryRoot(ws));
        }
        taskCache.set(fullCacheKey, result);
        return result;
    }

    return {
        tree,

        async rootPath(workspaceId, root) {
            return namedRoot(await workspace(workspaceId), root);
        },

        async read(workspaceId, filePath, root) {
            const ws = await workspace(workspaceId);
            if (!filePath) {throw new TaskOpError('Missing required query parameter: path', 400);}
            const taskRoot = primaryRoot(ws);
            const tasksFolder = root ? path.resolve(ws.rootPath, root) : taskRoot;
            const resolvedPath = path.resolve(tasksFolder, filePath);
            // Workspace markdown files outside the task folders can be written
            // (see write), so they can be read back too.
            const workspaceMarkdown = isWithinDirectory(resolvedPath, ws.rootPath) && resolvedPath.toLowerCase().endsWith('.md');
            if (!isWithinDirectory(resolvedPath, tasksFolder) && !isWithinTrustedReadOnlyDir(resolvedPath, dataDir) && !isWithinDirectory(resolvedPath, taskRoot) && !workspaceMarkdown) {
                throw new TaskOpError('Access denied: path is outside tasks folder', 403);
            }
            let stat: fs.Stats;
            try {
                stat = await fs.promises.stat(resolvedPath);
            } catch (err) {
                if (errno(err) === 'ENOENT') {throw new TaskOpError('File not found', 404);}
                throw new TaskOpError('Failed to read file', 500);
            }
            if (!stat.isFile()) {throw new TaskOpError('Not a file', 404);}
            if (stat.size > 4 * 1024 * 1024) {throw new TaskOpError('File too large (max 4MB)', 400);}
            return { content: await fs.promises.readFile(resolvedPath, 'utf-8'), mtime: stat.mtimeMs };
        },

        async write(workspaceId, filePath, content, expectedMtime, root) {
            const ws = await workspace(workspaceId);
            if (!filePath) {throw new TaskOpError('Missing required field: path', 400);}
            // Prefer the named root, then the primary root, then every
            // configured root, then any workspace markdown file.
            let resolvedPath: string | null = null;
            const roots = await allRoots(ws);
            if (root) {
                const match = roots.find(r => path.resolve(r.absolutePath) === path.resolve(root));
                if (match) {resolvedPath = resolveAndValidatePath(match.absolutePath, filePath);}
            }
            if (!resolvedPath) {
                const candidate = resolveAndValidatePath(primaryRoot(ws), filePath);
                if (candidate && fs.existsSync(candidate)) {resolvedPath = candidate;}
            }
            if (!resolvedPath) {
                for (const r of roots) {
                    const candidate = resolveAndValidatePath(r.absolutePath, filePath);
                    if (candidate && fs.existsSync(candidate)) {
                        resolvedPath = candidate;
                        break;
                    }
                }
            }
            if (!resolvedPath) {
                const wsResolved = resolveAndValidatePath(ws.rootPath, filePath);
                if (!wsResolved || !wsResolved.toLowerCase().endsWith('.md')) {
                    throw new TaskOpError('Access denied: path is outside tasks folder', 403);
                }
                resolvedPath = wsResolved;
            }

            // The file must exist: no creation through a write.
            let stat: fs.Stats;
            try {
                stat = await fs.promises.stat(resolvedPath);
            } catch (err) {
                if (errno(err) === 'ENOENT') {throw new TaskOpError('File not found', 404);}
                throw new TaskOpError('Failed to access file', 500);
            }
            if (!stat.isFile()) {throw new TaskOpError('Path is not a file', 400);}
            if (expectedMtime !== undefined && Math.round(stat.mtimeMs) !== Math.round(expectedMtime)) {
                throw new TaskConflictError(stat.mtimeMs, await fs.promises.readFile(resolvedPath, 'utf-8'));
            }
            try {
                await fs.promises.writeFile(resolvedPath, content, 'utf-8');
            } catch (err) {
                throw new TaskOpError('Failed to write file: ' + messageOf(err), 500);
            }
            changed(ws);
            return { mtime: (await fs.promises.stat(resolvedPath)).mtimeMs };
        },

        async createFolder(workspaceId, parent, name) {
            const ws = await workspace(workspaceId);
            if (!name.trim()) {throw new TaskOpError('Missing required field: name', 400);}
            const tasksFolder = primaryRoot(ws);
            const resolvedParent = resolveAndValidatePath(tasksFolder, parent || '');
            if (!resolvedParent) {throw new TaskOpError('Access denied: path is outside tasks folder', 403);}
            const folderPath = path.join(resolvedParent, name.trim());
            if (!resolveAndValidatePath(tasksFolder, path.relative(tasksFolder, folderPath))) {
                throw new TaskOpError('Access denied: path is outside tasks folder', 403);
            }
            try {
                await fs.promises.mkdir(folderPath, { recursive: true });
            } catch (err) {
                throw new TaskOpError('Failed to create folder: ' + messageOf(err), 500);
            }
            changed(ws);
            return { path: path.relative(tasksFolder, folderPath), name: name.trim() };
        },

        async createTask(workspaceId, folder, name, docType) {
            const ws = await workspace(workspaceId);
            const sanitizedName = name.trim();
            if (!sanitizedName) {throw new TaskOpError('Missing required field: name', 400);}
            const tasksFolder = primaryRoot(ws);
            const resolvedDir = resolveAndValidatePath(tasksFolder, folder || '');
            if (!resolvedDir) {throw new TaskOpError('Access denied: path is outside tasks folder', 403);}
            const filePath = path.join(resolvedDir, docType ? `${sanitizedName}.${docType}.md` : `${sanitizedName}.md`);
            if (!resolveAndValidatePath(tasksFolder, path.relative(tasksFolder, filePath))) {
                throw new TaskOpError('Access denied: path is outside tasks folder', 403);
            }
            if (fs.existsSync(filePath)) {throw new TaskOpError('File already exists', 409);}
            try {
                await fs.promises.mkdir(resolvedDir, { recursive: true });
                await fs.promises.writeFile(filePath, `---\nstatus: pending\n---\n\n# ${sanitizedName}\n`, 'utf-8');
            } catch (err) {
                throw new TaskOpError('Failed to create task: ' + messageOf(err), 500);
            }
            changed(ws);
            return { path: path.relative(tasksFolder, filePath), name: sanitizedName };
        },

        async rename(workspaceId, itemPath, newName) {
            const ws = await workspace(workspaceId);
            const tasksFolder = primaryRoot(ws);
            const resolvedPath = resolveItem(ws, tasksFolder, itemPath);
            if (!newName || !newName.trim()) {throw new TaskOpError('Missing required field: newName', 400);}
            if (/[/\\:*?<>|]/.test(newName.trim())) {
                throw new TaskOpError('New name contains invalid characters: / \\ : * ? < > |', 400);
            }
            // Double quotes are invalid on Windows: keep them as single quotes.
            const sanitizedName = newName.trim().replace(/"/g, "'");
            let stat: fs.Stats;
            try {
                stat = await fs.promises.stat(resolvedPath);
            } catch (err) {
                if (errno(err) === 'ENOENT') {throw new TaskOpError('File or folder not found', 404);}
                throw new TaskOpError('Failed to rename: ' + messageOf(err), 500);
            }
            const dir = path.dirname(resolvedPath);
            const done = (target: string) => {
                changed(ws);
                return { path: path.relative(tasksFolder, target), name: sanitizedName };
            };

            if (stat.isDirectory()) {
                const newPath = path.join(dir, sanitizedName);
                if (!resolveAndValidatePath(tasksFolder, path.relative(tasksFolder, newPath))) {
                    throw new TaskOpError('Access denied: path is outside tasks folder', 403);
                }
                if (fs.existsSync(newPath)) {throw new TaskOpError('A file or folder with that name already exists', 409);}
                await fs.promises.rename(resolvedPath, newPath);
                return done(newPath);
            }

            const basename = path.basename(resolvedPath);
            const ext = path.extname(basename);
            const nameWithoutExt = basename.slice(0, -ext.length);
            const docTypeParts = nameWithoutExt.split('.');
            if (docTypeParts.length >= 2) {
                // A document group (name.docType.md): rename every member.
                const baseGroupName = docTypeParts[0];
                const entries = await fs.promises.readdir(dir);
                if (entries.some(e => e.startsWith(sanitizedName + '.') && e.endsWith('.md'))) {
                    throw new TaskOpError('A document group with that name already exists', 409);
                }
                for (const file of entries.filter(e => e.startsWith(baseGroupName + '.') && e.endsWith('.md'))) {
                    await fs.promises.rename(path.join(dir, file), path.join(dir, sanitizedName + file.slice(baseGroupName.length)));
                }
                return done(path.join(dir, sanitizedName + docTypeParts.slice(1).map(p => '.' + p).join('') + ext));
            }
            const newPath = path.join(dir, sanitizedName + ext);
            if (!resolveAndValidatePath(tasksFolder, path.relative(tasksFolder, newPath))) {
                throw new TaskOpError('Access denied: path is outside tasks folder', 403);
            }
            if (fs.existsSync(newPath)) {throw new TaskOpError('A file with that name already exists', 409);}
            await fs.promises.rename(resolvedPath, newPath);
            return done(newPath);
        },

        async setStatus(workspaceId, itemPath, status) {
            const ws = await workspace(workspaceId);
            const resolvedPath = resolveItem(ws, primaryRoot(ws), itemPath);
            if (!(VALID_TASK_STATUSES as readonly string[]).includes(status)) {
                throw new TaskOpError('Invalid status. Must be one of: ' + VALID_TASK_STATUSES.join(', '), 400);
            }
            let stat: fs.Stats;
            try {
                stat = await fs.promises.stat(resolvedPath);
            } catch (err) {
                if (errno(err) === 'ENOENT') {throw new TaskOpError('File not found', 404);}
                throw new TaskOpError('Failed to access file', 500);
            }
            if (!stat.isFile()) {throw new TaskOpError('Status can only be set on files', 400);}
            try {
                let content = await fs.promises.readFile(resolvedPath, 'utf-8');
                const fmRegex = /^---\n([\s\S]*?)\n---/;
                const fmMatch = content.match(fmRegex);
                if (fmMatch) {
                    let frontmatter = fmMatch[1];
                    frontmatter = /^status:\s*.+$/m.test(frontmatter)
                        ? frontmatter.replace(/^status:\s*.+$/m, `status: ${status}`)
                        : `${frontmatter}\nstatus: ${status}`;
                    content = content.replace(fmRegex, `---\n${frontmatter}\n---`);
                } else {
                    content = `---\nstatus: ${status}\n---\n${content}`;
                }
                await fs.promises.writeFile(resolvedPath, content, 'utf-8');
            } catch (err) {
                throw new TaskOpError('Failed to update status: ' + messageOf(err), 500);
            }
            changed(ws);
        },

        async remove(workspaceId, itemPath, root) {
            const ws = await workspace(workspaceId);
            if (!itemPath) {throw new TaskOpError('Missing required field: path', 400);}
            const resolvedPath = resolveAndValidatePath(await namedRoot(ws, root), itemPath);
            if (!resolvedPath) {throw new TaskOpError('Access denied: path is outside tasks folder', 403);}
            try {
                const stat = await fs.promises.stat(resolvedPath);
                if (stat.isDirectory()) {await fs.promises.rm(resolvedPath, { recursive: true });} else {await fs.promises.unlink(resolvedPath);}
            } catch (err) {
                if (errno(err) === 'ENOENT') {throw new TaskOpError('File or folder not found', 404);}
                throw new TaskOpError('Failed to delete: ' + messageOf(err), 500);
            }
            changed(ws);
        },

        async move(workspaceId, sourcePath, destinationFolder, destinationWorkspaceId) {
            const ws = await workspace(workspaceId);
            if (!sourcePath) {throw new TaskOpError('Missing required field: sourcePath', 400);}
            const isCrossWorkspace = !!destinationWorkspaceId && destinationWorkspaceId !== ws.id;
            let destWs = ws;
            if (isCrossWorkspace) {
                const found = (await store.getWorkspaces()).find(w => w.id === destinationWorkspaceId);
                if (!found) {throw new TaskOpError('Destination workspace not found', 404);}
                destWs = found;
            }
            const sourceTasksFolder = primaryRoot(ws);
            const destTasksFolder = primaryRoot(destWs);
            const resolvedSource = resolveAndValidatePath(sourceTasksFolder, sourcePath);
            if (!resolvedSource) {throw new TaskOpError('Access denied: source path is outside tasks folder', 403);}
            const resolvedDest = destinationFolder ? resolveAndValidatePath(destTasksFolder, destinationFolder) : destTasksFolder;
            if (!resolvedDest) {throw new TaskOpError('Access denied: destination path is outside tasks folder', 403);}

            try {
                await fs.promises.stat(resolvedSource);
            } catch (err) {
                if (errno(err) === 'ENOENT') {throw new TaskOpError('Source file or folder not found', 404);}
                throw new TaskOpError('Failed to access source', 500);
            }
            try {
                if (!(await fs.promises.stat(resolvedDest)).isDirectory()) {throw new TaskOpError('Destination is not a directory', 400);}
            } catch (err) {
                if (err instanceof TaskOpError) {throw err;}
                if (errno(err) !== 'ENOENT') {throw new TaskOpError('Failed to access destination', 500);}
                if (!(isCrossWorkspace && resolvedDest === destTasksFolder)) {throw new TaskOpError('Destination folder not found', 404);}
                await fs.promises.mkdir(resolvedDest, { recursive: true });
            }

            const targetPath = path.join(resolvedDest, path.basename(resolvedSource));
            if (!isCrossWorkspace) {
                if (resolvedDest === path.dirname(resolvedSource)) {throw new TaskOpError('Source is already in the destination folder', 400);}
                if (isWithinDirectory(resolvedDest, resolvedSource)) {throw new TaskOpError('Cannot move a folder into itself or its descendant', 400);}
            }
            if (!resolveAndValidatePath(destTasksFolder, path.relative(destTasksFolder, targetPath))) {
                throw new TaskOpError('Access denied: target path is outside tasks folder', 403);
            }
            const finalTarget = await resolveCollision(targetPath);
            try {
                await fs.promises.rename(resolvedSource, finalTarget);
            } catch (err) {
                if (errno(err) !== 'EXDEV') {throw new TaskOpError('Failed to move: ' + messageOf(err), 500);}
                try {
                    await copyRecursive(resolvedSource, finalTarget);
                    await fs.promises.rm(resolvedSource, { recursive: true, force: true });
                } catch (copyErr) {
                    throw new TaskOpError('Failed to move (cross-device): ' + messageOf(copyErr), 500);
                }
            }
            changed(ws);
            if (isCrossWorkspace) {changed(destWs);}
            return { path: path.relative(destTasksFolder, finalTarget), name: path.basename(finalTarget) };
        },

        async archive(workspaceId, itemPath, archived, root) {
            const ws = await workspace(workspaceId);
            if (!itemPath) {throw new TaskOpError('Missing required field: path', 400);}
            const tasksFolder = await namedRoot(ws, root);
            const archiveFolder = path.join(tasksFolder, 'archive');
            const resolvedPath = resolveAndValidatePath(tasksFolder, itemPath);
            if (!resolvedPath) {throw new TaskOpError('Access denied: path is outside tasks folder', 403);}
            try {
                await fs.promises.stat(resolvedPath);
            } catch (err) {
                if (errno(err) === 'ENOENT') {throw new TaskOpError('File or folder not found', 404);}
                throw new TaskOpError('Failed to access path', 500);
            }
            let destPath: string;
            if (archived) {
                destPath = path.join(archiveFolder, path.relative(tasksFolder, resolvedPath));
            } else {
                const relFromArchive = path.relative(archiveFolder, resolvedPath);
                if (relFromArchive.startsWith('..')) {throw new TaskOpError('Path is not inside the archive folder', 400);}
                destPath = path.join(tasksFolder, relFromArchive);
            }
            try {
                destPath = await resolveCollision(destPath);
                await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
                await fs.promises.rename(resolvedPath, destPath);
            } catch (err) {
                throw new TaskOpError(`Failed to ${archived ? 'archive' : 'unarchive'}: ${messageOf(err)}`, 500);
            }
            changed(ws);
            return { path: path.relative(tasksFolder, destPath).replace(/\\/g, '/') };
        },

        async settings(workspaceId) {
            const ws = await workspace(workspaceId);
            const saved = await readTasksSettings(dataDir, ws.id);
            let folderPaths = saved.folderPaths;
            let hasDefaultFolderPaths = false;
            // With nothing saved yet, `.vscode/tasks` is a default extra folder when it exists.
            if (!saved.persisted && folderPaths.length === 0) {
                try {
                    if ((await fs.promises.stat(path.join(ws.rootPath, '.vscode', 'tasks'))).isDirectory()) {
                        folderPaths = ['.vscode/tasks'];
                        hasDefaultFolderPaths = true;
                    }
                } catch { /* no .vscode/tasks */ }
            }
            return { folderPaths, hasDefaultFolderPaths, taskRootPath: primaryRoot(ws) };
        },

        async setFolderPaths(workspaceId, folderPaths) {
            const ws = await workspace(workspaceId);
            for (const p of folderPaths) {
                if (typeof p !== 'string' || p.trim() === '') {throw new TaskOpError('Each folderPath must be a non-empty string', 400);}
                const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(ws.rootPath, p);
                if (!isWithinDirectory(abs, ws.rootPath) && !isWithinTrustedReadOnlyDir(abs, dataDir)) {
                    throw new TaskOpError(`Path outside trusted directories: ${p}`, 403);
                }
            }
            await writeTasksSettings(dataDir, ws.id, { folderPaths });
            changed(ws);
            deps.onTasksChanged?.(ws.id);
            return (await readTasksSettings(dataDir, ws.id)).folderPaths;
        },
    };

    /** A task-root path, or (for workspace markdown files) a workspace path. */
    function resolveItem(ws: WorkspaceInfo, tasksFolder: string, itemPath: string): string {
        if (!itemPath) {throw new TaskOpError('Missing required field: path', 400);}
        const resolved = resolveAndValidatePath(tasksFolder, itemPath);
        if (resolved) {return resolved;}
        const wsResolved = resolveAndValidatePath(ws.rootPath, itemPath);
        if (!wsResolved || !wsResolved.endsWith('.md')) {throw new TaskOpError('Access denied: path is outside workspace', 403);}
        return wsResolved;
    }
}
