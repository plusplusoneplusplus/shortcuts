/**
 * FileService's TASKS root: a repo's task plan folders over
 * `createTasksFileOps` (no loopback). Root id is the repo id; root name a
 * task folder's absolute path ("" = the repo's own task root). Paths are
 * relative to that folder, or absolute for workspace markdown files outside
 * it (reads and writes only).
 */

import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { FileSchema, TaskInfoSchema, type File, type FileService } from '@plusplusoneplusplus/coc-api';
import type { TasksFileOps } from '../tasks/tasks-file-ops';
import { TaskConflictError, TaskOpError, type TaskDocument, type TaskFolder } from '@plusplusoneplusplus/coc-native';

type Impl = ServiceImpl<typeof FileService>;
type TaskInit = MessageInitShape<typeof TaskInfoSchema>;

const CODE: Record<number, Code> = {
    400: Code.InvalidArgument,
    403: Code.PermissionDenied,
    404: Code.NotFound,
    409: Code.AlreadyExists,
};

/** Runs a task operation, turning its HTTP-style status into a Connect code. */
export async function tasksCall<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (err) {
        if (err instanceof TaskConflictError) {throw new ConnectError(err.message, Code.Aborted);}
        if (err instanceof TaskOpError) {throw new ConnectError(err.message, CODE[err.statusCode] ?? Code.Internal);}
        throw err;
    }
}

const required = (value: string | undefined, name: string) => {
    if (!value) {throw new ConnectError(`${name} is required`, Code.InvalidArgument);}
    return value;
};
const slash = (p: string) => p.replace(/\\/g, '/');
const nameOf = (p: string) => slash(p).slice(slash(p).lastIndexOf('/') + 1);
const parentOf = (p: string) => (slash(p).includes('/') ? slash(p).slice(0, slash(p).lastIndexOf('/')) : '');
const date = (value: unknown) => {
    const d = value instanceof Date ? value : typeof value === 'string' || typeof value === 'number' ? new Date(value) : undefined;
    return d && !Number.isNaN(d.getTime()) ? timestampFromDate(d) : undefined;
};
const entry = (path: string, name: string, isDir: boolean, task: TaskInit, updatedAt?: ReturnType<typeof date>) =>
    create(FileSchema, { path: slash(path), name, isDir, task, updatedAt });

/** The task tree as a pre-order listing: each folder, then its documents, then its sub-folders. */
export function flattenTaskTree(root: TaskFolder): File[] {
    const out: File[] = [];
    const doc = (d: TaskDocument, depth: number, kind: 'single' | 'grouped' | 'context') => {
        const rel = d.relativePath ? slash(d.relativePath) : '';
        out.push(entry(rel ? `${rel}/${d.fileName}` : d.fileName, d.fileName, false, {
            depth, taskRootPath: d.taskRootPath ?? '', absolutePath: d.filePath ?? '', relativePath: rel,
            baseName: d.baseName, docType: d.docType ?? '', status: d.status ?? '', archived: d.isArchived,
            grouped: kind === 'grouped', context: kind === 'context',
        }, date(d.modifiedTime)));
    };
    const walk = (folder: TaskFolder, depth: number) => {
        out.push(entry(folder.relativePath ?? '', folder.name, true, {
            depth, taskRootPath: folder.taskRootPath ?? '', absolutePath: folder.folderPath ?? '',
            relativePath: slash(folder.relativePath ?? ''), archived: folder.isArchived === true,
        }));
        for (const d of folder.singleDocuments ?? []) {doc(d, depth + 1, 'single');}
        for (const g of folder.documentGroups ?? []) {for (const d of g.documents) {doc(d, depth + 1, 'grouped');}}
        for (const d of (folder.contextDocuments ?? []) as TaskDocument[]) {doc(d, depth + 1, 'context');}
        for (const child of folder.children ?? []) {walk(child, depth + 1);}
    };
    walk(root, 0);
    return out;
}

export function createTaskFiles(ops: TasksFileOps): Pick<Impl, 'listFiles' | 'getFile' | 'createFile' | 'updateFile' | 'deleteFile' | 'searchFiles'> {
    const fileOf = (path: string, mtime: number, size?: number) => create(FileSchema, {
        path: slash(path), name: nameOf(path), revision: String(mtime), updatedAt: date(mtime), size: BigInt(size ?? 0),
    });

    return {
        async listFiles(req) {
            const ws = required(req.root?.id, 'root.id');
            if (req.path || req.root?.name) {throw new ConnectError('task roots list the whole merged tree (root name and path "")', Code.InvalidArgument);}
            return { files: flattenTaskTree(await tasksCall(() => ops.tree(ws))), truncated: false };
        },

        async getFile(req) {
            const ws = required(req.root?.id, 'root.id');
            const path = required(req.path, 'path');
            const read = await tasksCall(() => ops.read(ws, path, req.root?.name ?? ''));
            return { file: fileOf(path, read.mtime, Buffer.byteLength(read.content)), content: read.content, binary: false, mimeType: 'text/markdown' };
        },

        async createFile(req) {
            const ws = required(req.root?.id, 'root.id');
            const path = slash(required(req.path, 'path'));
            if (req.root?.name) {throw new ConnectError('task files are created in the repo\'s own task root', Code.InvalidArgument);}
            if (req.content || req.binary) {throw new ConnectError('task files are created from the template; write content after', Code.InvalidArgument);}
            if (req.isDir) {
                const made = await tasksCall(() => ops.createFolder(ws, parentOf(path), nameOf(path)));
                return { file: create(FileSchema, { path: slash(made.path), name: made.name, isDir: true }) };
            }
            // "<folder>/<name>.md" or "<folder>/<name>.<docType>.md".
            const fileName = nameOf(path);
            if (!fileName.toLowerCase().endsWith('.md')) {throw new ConnectError('task files end in .md', Code.InvalidArgument);}
            const parts = fileName.slice(0, -3).split('.');
            const docType = parts.length >= 2 ? parts.pop() : undefined;
            const made = await tasksCall(() => ops.createTask(ws, parentOf(path), parts.join('.'), docType));
            return { file: create(FileSchema, { path: slash(made.path), name: nameOf(made.path) }) };
        },

        async updateFile(req) {
            const ws = required(req.root?.id, 'root.id');
            const root = req.root?.name ?? '';
            let path = required(req.path, 'path');
            const mask = req.updateMask?.paths ?? [];
            if (mask.length === 0) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            const unknown = mask.filter(f => !['content', 'path', 'name', 'task.status', 'task.archived'].includes(f));
            if (unknown.length > 0) {throw new ConnectError(`can't update ${unknown.join(', ')}`, Code.InvalidArgument);}
            let result: File = create(FileSchema, { path: slash(path), name: nameOf(path) });

            if (mask.includes('content')) {
                if (req.binary) {throw new ConnectError('task files are written as text', Code.InvalidArgument);}
                const expected = req.baseRevision ? Number(req.baseRevision) : undefined;
                if (req.baseRevision && !Number.isFinite(expected)) {throw new ConnectError(`bad base_revision ${req.baseRevision}`, Code.InvalidArgument);}
                const written = await tasksCall(() => ops.write(ws, path, req.content, expected, root));
                result = fileOf(path, written.mtime, Buffer.byteLength(req.content));
            }
            if (mask.includes('task.status')) {
                const status = required(req.file?.task?.status, 'file.task.status');
                await tasksCall(() => ops.setStatus(ws, path, status));
                result.task = create(TaskInfoSchema, { status });
            }
            if (mask.includes('name')) {
                const renamed = await tasksCall(() => ops.rename(ws, path, required(req.file?.name, 'file.name')));
                path = renamed.path;
                result = create(FileSchema, { path: slash(renamed.path), name: nameOf(renamed.path) });
            }
            if (mask.includes('path')) {
                // A move: into file.path's folder, keeping the name (collisions get a suffix).
                const to = slash(req.file?.path ?? '');
                const destWs = req.destinationRoot?.id || undefined;
                const moved = await tasksCall(() => ops.move(ws, path, parentOf(to), destWs));
                path = moved.path;
                result = create(FileSchema, { path: slash(moved.path), name: moved.name });
            }
            if (mask.includes('task.archived')) {
                const archived = req.file?.task?.archived ?? false;
                const done = await tasksCall(() => ops.archive(ws, path, archived, root));
                result = create(FileSchema, { path: done.path, name: nameOf(done.path), task: { archived } });
            }
            return { file: result };
        },

        async deleteFile(req) {
            const ws = required(req.root?.id, 'root.id');
            await tasksCall(() => ops.remove(ws, required(req.path, 'path'), req.root?.name ?? ''));
            return {};
        },

        async searchFiles() {
            throw new ConnectError('task roots are not searched here; list the tree', Code.Unimplemented);
        },
    };
}
