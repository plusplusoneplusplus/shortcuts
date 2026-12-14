/**
 * FileService: files in a Root (repo checkout, notes, project files) behind one
 * set of verbs. Each root goes through this server's own REST routes for now,
 * like the other first-step services; the routes go once the dashboard moves.
 */

import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    FileSchema, FileService, RootKind, codePointRange, codePointRangesOf, snippetAround,
    type File, type FileSearchResultSchema, type Root,
} from '@plusplusoneplusplus/coc-api';
import { loopbackJson } from './loopback';
import { createTaskFiles } from './task-files';
import type { TasksFileOps } from '../tasks/tasks-file-ops';
import { NotesConflictError, NotesOpError, type NotesFileOps } from '../notes/notes-file-ops';
import type { TreeNode } from '../notes/notes-tree';

export interface FileServiceDeps {
    /** This server's own REST base URL; repo and project-file calls go through its routes. */
    getLocalBaseUrl: () => string;
    /** Task roots (ROOT_KIND_TASKS); without it they are Unimplemented. */
    tasks?: TasksFileOps;
    /** Notes roots. */
    notes: NotesFileOps;
}

/** Runs a notes operation, turning its status into a Connect code (409 into `conflict`, Aborted for a stale write). */
export async function notesCall<T>(work: () => Promise<T>, conflict: Code = Code.FailedPrecondition): Promise<T> {
    try {
        return await work();
    } catch (err) {
        if (err instanceof NotesConflictError) {throw new ConnectError(err.message, Code.Aborted);}
        if (!(err instanceof NotesOpError)) {throw err;}
        const code = err.statusCode === 404 ? Code.NotFound
            : err.statusCode === 400 ? Code.InvalidArgument
                : err.statusCode === 403 ? Code.PermissionDenied
                    : err.statusCode === 409 ? conflict : Code.Internal;
        throw new ConnectError(err.message, code);
    }
}

type FileInit = MessageInitShape<typeof FileSchema>;
type SearchResult = { path: string; line: number; text: string; highlights: { start: number; length: number }[] } & MessageInitShape<typeof FileSearchResultSchema>;

const query = (params: Record<string, string | number | boolean | undefined>) => {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== '' && value !== false) {q.set(key, String(value));}
    }
    const text = q.toString();
    return text ? `?${text}` : '';
};

const required = (value: string | undefined, name: string) => {
    if (!value) {throw new ConnectError(`${name} is required`, Code.InvalidArgument);}
    return value;
};

const clean = (p: string) => p.replace(/^\/+|\/+$/g, '');
const isAbsolutePath = (p: string) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
const nameOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const parentOf = (p: string) => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
const file = (init: FileInit) => create(FileSchema, init);
const timestamp = (iso?: string | number) => {
    if (iso === undefined || iso === '') {return undefined;}
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? undefined : timestampFromDate(date);
};
const TEXT_TYPES = /^(text\/|application\/(json|xml|javascript)|image\/svg\+xml)/;

/** Case-insensitive ranges of `needle` in `text`, in code points. */
function rangesOf(text: string, needle: string): { start: number; length: number }[] {
    const hit = snippetAround(text, needle, 10_000);
    return hit?.highlights ?? [];
}

interface RootOps {
    list(path: string, recursive: boolean): Promise<{ files: File[]; truncated: boolean; rootPath?: string }>;
    get(path: string): Promise<{ file: File; content: string; binary: boolean; mimeType: string }>;
    create(path: string, isDir: boolean, content: string, binary: boolean): Promise<File>;
    write(path: string, content: string, binary: boolean, baseRevision: string): Promise<File>;
    move(path: string, to: string): Promise<File>;
    pin?(path: string, pinned: boolean): Promise<File>;
    order?(path: string, order: string[]): Promise<File>;
    remove(path: string): Promise<void>;
    search(req: { query: string; content: boolean; path: string; caseSensitive: boolean; wholeWord: boolean; regex: boolean; limit: number }): Promise<{ results: SearchResult[]; truncated: boolean }>;
}

export function createFileService(deps: FileServiceDeps): ServiceImpl<typeof FileService> {
    const call = <T>(pathname: string, method = 'GET', body?: unknown) => loopbackJson<T>(deps.getLocalBaseUrl(), pathname, method, body);

    function repoRoot(id: string): RootOps {
        const base = `/api/repos/${encodeURIComponent(id)}`;
        interface Entry { name: string; type: 'dir' | 'file'; size?: number; path: string }
        const toFile = (e: Entry) => file({ path: e.path, name: e.name, isDir: e.type === 'dir', size: BigInt(e.size ?? 0) });
        const read = (path: string) => call<{ content: string; encoding: 'utf-8' | 'base64'; mimeType: string }>(`${base}/blob${query({ path })}`);
        const exists = async (path: string) => read(path).then(() => true, (err: unknown) => {
            if (err instanceof ConnectError && err.code === Code.NotFound) {return false;}
            if (err instanceof ConnectError && err.code === Code.InvalidArgument) {return true;} // a folder
            throw err;
        });
        const write = async (path: string, content: string, binary: boolean) => {
            if (binary) {throw new ConnectError('repo files are written as text', Code.InvalidArgument);}
            await call(`${base}/blob${query({ path })}`, 'PUT', { content });
            return file({ path, name: nameOf(path), size: BigInt(Buffer.byteLength(content)) });
        };
        return {
            async list(path, recursive) {
                if (recursive) {throw new ConnectError('recursive listing is for notes and project files', Code.InvalidArgument);}
                const result = await call<{ entries: Entry[]; truncated?: boolean }>(`${base}/tree${query({ path: path || undefined })}`);
                return { files: result.entries.map(toFile), truncated: result.truncated ?? false };
            },
            async get(path) {
                const blob = await read(path);
                const binary = blob.encoding === 'base64';
                const size = binary ? Buffer.from(blob.content, 'base64').length : Buffer.byteLength(blob.content);
                return { file: file({ path, name: nameOf(path), size: BigInt(size) }), content: blob.content, binary, mimeType: blob.mimeType };
            },
            async create(path, isDir, content, binary) {
                if (isDir) {throw new ConnectError('folders can\'t be created in a repo root', Code.InvalidArgument);}
                if (await exists(path)) {throw new ConnectError(`${path} already exists`, Code.AlreadyExists);}
                return write(path, content, binary);
            },
            async write(path, content, binary) {
                return write(path, content, binary);
            },
            async move() {
                throw new ConnectError('repo files can\'t be moved here; use GitService', Code.InvalidArgument);
            },
            async remove(path) {
                await call(`${base}/entry${query({ path })}`, 'DELETE');
            },
            async search(req) {
                if (!req.content) {
                    const limit = Math.min(req.limit > 0 ? req.limit : 50, 500);
                    const result = await call<{ results: Array<{ path: string; indices?: number[] }>; truncated?: boolean }>(`${base}/search${query({ q: req.query, path: req.path || undefined, limit })}`);
                    return {
                        results: result.results.map(r => ({ path: r.path, line: 0, text: nameOf(r.path), highlights: codePointRangesOf(r.path, r.indices ?? []) })),
                        truncated: result.truncated ?? false,
                    };
                }
                const limit = Math.min(req.limit > 0 ? req.limit : 200, 500);
                const result = await call<{ matches: Array<{ path: string; line: number; text: string; startColumn: number; endColumn: number }>; truncated?: boolean }>(
                    `${base}/search/content${query({ q: req.query, path: req.path || undefined, caseSensitive: req.caseSensitive, wholeWord: req.wholeWord, regex: req.regex, limit })}`);
                // The route returns one row per hit; a line with several hits becomes one result.
                const byLine = new Map<string, SearchResult>();
                for (const m of result.matches) {
                    const key = `${m.path}\n${m.line}`;
                    const entry: SearchResult = byLine.get(key) ?? { path: m.path, line: m.line, text: m.text, highlights: [] };
                    entry.highlights.push(codePointRange(m.text, m.startColumn, m.endColumn));
                    byLine.set(key, entry);
                }
                return { results: [...byLine.values()], truncated: result.truncated ?? false };
            },
        };
    }

    function notesRoot(id: string, name: string): RootOps {
        const notes = deps.notes;
        const root = name || undefined;
        const page = (path: string, mtime?: number, size?: number) => file({
            path, name: nameOf(path), revision: mtime === undefined ? '' : String(mtime), updatedAt: timestamp(mtime), size: BigInt(size ?? 0),
        });
        const toFile = (n: TreeNode, system: string[]) => file({
            path: n.path, name: n.name, isDir: n.type !== 'page', updatedAt: timestamp(n.lastModifiedAt), system: n.type !== 'page' && system.includes(n.path),
        });
        const flatten = (nodes: TreeNode[], system: string[]): File[] =>
            nodes.flatMap(n => [toFile(n, system), ...(n.type !== 'page' ? flatten(n.children ?? [], system) : [])]);
        const write = async (path: string, content: string, binary: boolean, baseRevision: string) => {
            if (binary) {throw new ConnectError('notes are written as text', Code.InvalidArgument);}
            const expectedMtime = baseRevision ? Number(baseRevision) : undefined;
            if (baseRevision && !Number.isFinite(expectedMtime)) {throw new ConnectError(`bad base_revision ${baseRevision}`, Code.InvalidArgument);}
            const result = await notesCall(() => notes.write(id, path, content, expectedMtime, root));
            return page(path, result.mtime, Buffer.byteLength(content));
        };
        return {
            async list(path, recursive) {
                const tree = await notesCall(() => notes.tree(id, root));
                let nodes = tree.tree;
                if (path) {
                    const find = (list: TreeNode[]): TreeNode | undefined => {
                        for (const n of list) {
                            if (n.path === path) {return n;}
                            const inner = n.type !== 'page' ? find(n.children ?? []) : undefined;
                            if (inner) {return inner;}
                        }
                        return undefined;
                    };
                    const folder = find(nodes);
                    if (!folder || folder.type === 'page') {throw new ConnectError(`folder ${path} not found`, Code.NotFound);}
                    nodes = folder.children ?? [];
                }
                return {
                    files: recursive ? flatten(nodes, tree.systemFolders) : nodes.map(n => toFile(n, tree.systemFolders)),
                    truncated: false,
                    rootPath: tree.notesRoot,
                };
            },
            async get(path) {
                const note = await notesCall(() => notes.read(id, path, root));
                return { file: page(path, note.mtime, Buffer.byteLength(note.content)), content: note.content, binary: false, mimeType: 'text/markdown' };
            },
            async create(path, isDir, content, binary) {
                if (binary) {throw new ConnectError('notes are written as text', Code.InvalidArgument);}
                const type = isDir ? (path.includes('/') ? 'section' : 'notebook') : 'page';
                const created = await notesCall(() => notes.create(id, path, type, root), Code.AlreadyExists);
                if (isDir) {return file({ path: created.path, name: nameOf(created.path), isDir: true });}
                if (content) {return write(created.path, content, false, '');}
                return (await this.get(created.path)).file;
            },
            write,
            async move(path, to) {
                const moved = await notesCall(() => notes.rename(id, path, to, root), Code.AlreadyExists);
                return file({ path: moved.newPath, name: nameOf(moved.newPath) });
            },
            async order(path, order) {
                await notesCall(() => notes.order(id, path, order, root));
                return file({ path, name: nameOf(path), isDir: true, order });
            },
            async remove(path) {
                await notesCall(() => notes.remove(id, path, root));
            },
            async search(req) {
                const limit = Math.min(req.limit > 0 ? req.limit : req.content ? 200 : 50, 500);
                const found = await notesCall(() => notes.search(id, req.query, root));
                const results = found.results.flatMap(r => r.matches
                    .filter(m => req.content ? m.line > 0 : m.line === 0)
                    .map((m): SearchResult => ({ path: r.path, line: m.line, text: m.text, highlights: rangesOf(m.text, req.query) })));
                return { results: results.slice(0, limit), truncated: found.truncated || results.length > limit };
            },
        };
    }

    function projectFilesRoot(id: string): RootOps {
        const base = `/api/repo-groups/${encodeURIComponent(id)}/files`;
        interface Entry { path: string; name: string; type: 'file' | 'folder'; size?: number; modifiedAt: string }
        interface Listing { entries: Entry[]; pinnedFiles: string[] }
        const toFile = (e: Entry, pinned: string[]) => file({
            path: e.path, name: e.name, isDir: e.type === 'folder', size: BigInt(e.size ?? 0),
            revision: e.type === 'folder' ? '' : e.modifiedAt, updatedAt: timestamp(e.modifiedAt), pinned: pinned.includes(e.path),
        });
        const listing = (path: string) => call<Listing>(`${base}${query({ path })}`);
        const entryOf = async (path: string) => {
            const parent = await listing(parentOf(path));
            const entry = parent.entries.find(e => e.path === path);
            return entry ? toFile(entry, parent.pinnedFiles) : undefined;
        };
        const mustEntry = async (path: string) => {
            const found = await entryOf(path);
            if (!found) {throw new ConnectError(`${path} not found`, Code.NotFound);}
            return found;
        };
        const put = async (path: string, content: string, binary: boolean) => {
            const contentBase64 = binary ? content : Buffer.from(content, 'utf8').toString('base64');
            await call(`${base}/content`, 'PUT', { path, contentBase64 });
            return mustEntry(path);
        };
        const walk = async (path: string): Promise<File[]> => {
            const here = await listing(path);
            const files = here.entries.map(e => toFile(e, here.pinnedFiles));
            const nested = await Promise.all(files.map(f => f.isDir ? walk(f.path) : Promise.resolve([])));
            return files.flatMap((f, i) => [f, ...nested[i]]);
        };
        return {
            async list(path, recursive) {
                if (recursive) {return { files: await walk(path), truncated: false };}
                const here = await listing(path);
                return { files: here.entries.map(e => toFile(e, here.pinnedFiles)), truncated: false };
            },
            async get(path) {
                const found = await mustEntry(path);
                if (found.isDir) {throw new ConnectError(`${path} is a folder`, Code.InvalidArgument);}
                const res = await fetch(`${deps.getLocalBaseUrl()}${base}/content${query({ path })}`);
                if (!res.ok) {throw new ConnectError(`HTTP ${res.status} reading ${path}`, res.status === 404 ? Code.NotFound : Code.Internal);}
                const mimeType = (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0].trim();
                const bytes = Buffer.from(await res.arrayBuffer());
                const binary = !TEXT_TYPES.test(mimeType);
                return { file: found, content: binary ? bytes.toString('base64') : bytes.toString('utf8'), binary, mimeType };
            },
            async create(path, isDir, content, binary) {
                if (await entryOf(path)) {throw new ConnectError(`${path} already exists`, Code.AlreadyExists);}
                if (isDir) {
                    await call(`${base}/folder`, 'POST', { path });
                    return mustEntry(path);
                }
                return put(path, content, binary);
            },
            async write(path, content, binary, baseRevision) {
                if (baseRevision && (await mustEntry(path)).revision !== baseRevision) {
                    throw new ConnectError(`${path} changed since revision ${baseRevision}`, Code.Aborted);
                }
                return put(path, content, binary);
            },
            async move(path, to) {
                await call(`${base}/move`, 'POST', { from: path, to });
                return mustEntry(to);
            },
            async pin(path, pinned) {
                await call(`${base}/pin`, 'POST', { path, pinned });
                return mustEntry(path);
            },
            async remove(path) {
                await call(`${base}${query({ path })}`, 'DELETE');
            },
            async search(req) {
                if (req.content) {throw new ConnectError('project files are searched by name', Code.InvalidArgument);}
                const limit = Math.min(req.limit > 0 ? req.limit : 50, 500);
                const results = (await walk(clean(req.path))).filter(f => !f.isDir).flatMap(f => {
                    const highlights = rangesOf(f.name, req.query);
                    return highlights.length > 0 ? [{ path: f.path, line: 0, text: f.name, highlights }] : [];
                });
                return { results: results.slice(0, limit), truncated: results.length > limit };
            },
        };
    }

    /** Notes keep absolute paths (plans and skill files outside the notes folder); other roots are relative. */
    const pathIn = (root: Root | undefined, p: string) => (root?.kind === RootKind.NOTES && isAbsolutePath(p) ? p : clean(p));

    function opsFor(root: Root | undefined): RootOps {
        const id = required(root?.id, 'root.id');
        switch (root?.kind) {
            case RootKind.REPO: return repoRoot(id);
            case RootKind.NOTES: return notesRoot(id, root.name);
            case RootKind.PROJECT_FILES: return projectFilesRoot(id);
            default: throw new ConnectError('root.kind is required', Code.InvalidArgument);
        }
    }

    const taskFiles = deps.tasks ? createTaskFiles(deps.tasks) : undefined;
    const tasksOf = (root: Root | undefined) => {
        if (root?.kind !== RootKind.TASKS) {return undefined;}
        if (!taskFiles) {throw new ConnectError('task roots are not served here', Code.Unimplemented);}
        return taskFiles;
    };

    return {
        async listFiles(req, ctx) {
            const tasks = tasksOf(req.root);
            if (tasks) {return tasks.listFiles(req, ctx);}
            return opsFor(req.root).list(clean(req.path), req.recursive);
        },
        async getFile(req, ctx) {
            const tasks = tasksOf(req.root);
            if (tasks) {return tasks.getFile(req, ctx);}
            return opsFor(req.root).get(required(pathIn(req.root, req.path), 'path'));
        },
        async createFile(req, ctx) {
            const tasks = tasksOf(req.root);
            if (tasks) {return tasks.createFile(req, ctx);}
            return { file: await opsFor(req.root).create(required(clean(req.path), 'path'), req.isDir, req.content, req.binary) };
        },
        async updateFile(req, ctx) {
            const tasks = tasksOf(req.root);
            if (tasks) {return tasks.updateFile(req, ctx);}
            const ops = opsFor(req.root);
            const mask = req.updateMask?.paths ?? [];
            // A notes folder order may name the root itself ("").
            let path = mask.length === 1 && mask[0] === 'order' ? pathIn(req.root, req.path) : required(pathIn(req.root, req.path), 'path');
            if (mask.length === 0) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            const unknown = mask.filter(f => !['content', 'path', 'pinned', 'order'].includes(f));
            if (unknown.length > 0) {throw new ConnectError(`can't update ${unknown.join(', ')}`, Code.InvalidArgument);}
            if (mask.includes('pinned') && !ops.pin) {throw new ConnectError('only project files can be pinned', Code.InvalidArgument);}
            if (mask.includes('order') && !ops.order) {throw new ConnectError('order is for notes folders', Code.InvalidArgument);}
            let result: File | undefined;
            if (mask.includes('content')) {result = await ops.write(path, req.content, req.binary, req.baseRevision);}
            if (mask.includes('path')) {
                result = await ops.move(path, required(clean(req.file?.path ?? ''), 'file.path'));
                path = result.path;
            }
            if (mask.includes('pinned')) {result = await ops.pin!(path, req.file?.pinned ?? false);}
            if (mask.includes('order')) {result = await ops.order!(path, [...(req.file?.order ?? [])]);}
            return { file: result };
        },
        async deleteFile(req, ctx) {
            const tasks = tasksOf(req.root);
            if (tasks) {return tasks.deleteFile(req, ctx);}
            await opsFor(req.root).remove(required(clean(req.path), 'path'));
            return {};
        },
        async searchFiles(req, ctx) {
            const tasks = tasksOf(req.root);
            if (tasks) {return tasks.searchFiles(req, ctx);}
            return opsFor(req.root).search({ ...req, query: required(req.query, 'query') });
        },
    };
}

export function registerFileService(router: ConnectRouter, deps: FileServiceDeps): void {
    router.service(FileService, createFileService(deps));
}
