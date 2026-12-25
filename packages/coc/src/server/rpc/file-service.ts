/**
 * FileService: files in a Root (repo checkout, notes, project files) behind one
 * set of verbs. Repo roots run on the repo's native file index
 * (`RepoTreeService`), project files on `createProjectFileOps` and notes on
 * `NotesFileOps`.
 */

import * as fs from 'fs';
import { createHash } from 'crypto';
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    FileSchema, FileService, FileView, PreviewKind, RootInfoSchema, RootKind, RootSchema, codePointRange, codePointRangesOf, snippetAround,
    type File, type FilePreviewSchema, type FileSearchResultSchema, type GetFileRequest, type Root,
} from '@plusplusoneplusplus/coc-api';
import type { RepoTreeService } from '../repos/tree-service';
import { CONTENT_SEARCH_MAX_RESULTS } from '../repos/types';
import { ProjectFileNotFoundError, ProjectFilePathError, ProjectNotFoundError, type ProjectFileOps } from '@plusplusoneplusplus/coc-native';
import { projectFileMimeType, type ProjectFileEntry } from '@plusplusoneplusplus/coc-native';
import { RepoGroupValidationError } from '../workspaces/repo-group-workspace';
import { ProjectSearchNotFoundError, type ProjectSearchOps } from '../workspaces/project-search-ops';
import { RepoGroupContentSearchAbortedError } from '../workspaces/repo-group-content-search';
import { createTaskFiles } from './task-files';
import type { ArtifactFiles } from './artifact-files';
import type { TasksFileOps } from '../tasks/tasks-file-ops';
import { NotesConflictError, NotesOpError, type NotesFileOps } from '../notes/notes-file-ops';
import {
    DEFAULT_ROOT_ID, type NativeNotesTreeNode, normalizeRelativeNotePath, NotesRootError, type NotesRootEntry, type NotesRootOps,
} from '@plusplusoneplusplus/coc-native';
import type { FilePreviewOps } from '../tasks/file-preview-ops';
import { readTrustedServerFile, type ServerFsOptions } from '../workspaces/server-fs';
import { FilePreviewError, ServerFsError, browseServerFolder, type FilePreview } from '@plusplusoneplusplus/coc-native';
import { RepoFileActionError, replaceRepoText, repoFileIdentity, revealRepoFile } from '../repos/repo-file-actions';
import type { NoteChatOps } from '../notes/note-chat-binding-ops';

export interface FileServiceDeps {
    /** Task roots (ROOT_KIND_TASKS); without it they are Unimplemented. */
    tasks?: TasksFileOps;
    /** Notes roots. */
    notes: NotesFileOps;
    /** Repo roots: the shared native file index and the Explorer delete switch. */
    repos: { tree: RepoTreeService };
    /** Project files roots. */
    projectFiles: ProjectFileOps;
    /** Named notes roots (ListRoots / CreateRoot / DeleteRoot); without it they are Unimplemented. */
    notesRoots?: NotesRootOps;
    /** GetFile's preview views; without it they are Unimplemented. */
    previews?: FilePreviewOps;
    /** Notes roots' chat bindings (ListFiles note_chats, UpdateFile note_chat); Unimplemented without it. */
    noteChats?: NoteChatOps;
    /** The server root (ROOT_KIND_SERVER): trusted reads need the data folder and the registered repos. */
    serverFs?: ServerFsOptions;
    /** SearchFiles on project roots; without it they are Unimplemented. */
    projectSearch?: ProjectSearchOps;
    /** Artifacts roots (ROOT_KIND_ARTIFACTS) and RunCanvas; without it they are Unimplemented. */
    artifacts?: ArtifactFiles;
}

const SERVER_FS_CODES: Record<ServerFsError['status'], Code> = {
    403: Code.PermissionDenied,
    404: Code.NotFound,
    413: Code.InvalidArgument,
};

async function serverFsCall<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (err) {
        if (err instanceof ServerFsError) {throw new ConnectError(err.message, SERVER_FS_CODES[err.status]);}
        throw err;
    }
}

async function repoActionCall<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (err) {
        if (err instanceof RepoFileActionError) {throw new ConnectError(err.message, err.kind === 'invalid' ? Code.InvalidArgument : Code.NotFound);}
        throw err;
    }
}

const PREVIEW_CODES: Record<FilePreviewError['status'], Code> = {
    400: Code.InvalidArgument,
    403: Code.PermissionDenied,
    404: Code.NotFound,
    413: Code.InvalidArgument,
    415: Code.InvalidArgument,
    500: Code.Internal,
};

async function previewCall<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (err) {
        if (err instanceof FilePreviewError) {throw new ConnectError(err.message, PREVIEW_CODES[err.status]);}
        throw err;
    }
}

/** A preview as FilePreview fields. */
export function toPreviewFile(preview: FilePreview) {
    const base = { path: preview.path, resolvedRepoId: preview.resolvedWorkspaceId, name: preview.name };
    switch (preview.type) {
        case 'directory':
            return {
                ...base, kind: PreviewKind.DIRECTORY,
                entries: preview.entries.map(e => ({ name: e.name, isDir: e.isDirectory })),
                totalEntries: preview.totalEntries, truncated: preview.truncated,
            };
        case 'image':
            return { ...base, kind: PreviewKind.IMAGE, mimeType: preview.mimeType, data: new Uint8Array(preview.data), size: BigInt(preview.size) };
        case 'image-too-large':
            return { ...base, kind: PreviewKind.IMAGE_TOO_LARGE, size: BigInt(preview.size) };
        case 'file':
            return {
                ...base, kind: PreviewKind.FILE, lines: preview.lines, totalLines: preview.totalLines,
                truncated: preview.truncated, language: preview.language, mtimeMs: preview.mtime, content: preview.content,
            };
    }
}

const NOTES_ROOT_CODES: Record<NotesRootError['kind'], Code> = {
    'not-found': Code.NotFound,
    invalid: Code.InvalidArgument,
    exists: Code.AlreadyExists,
};

async function notesRootCall<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (err) {
        if (err instanceof NotesRootError) {throw new ConnectError(err.message, NOTES_ROOT_CODES[err.kind]);}
        throw err;
    }
}

/** A notes root entry as RootInfo; the default root has the empty name. */
export function toNotesRootInfo(workspaceId: string, entry: NotesRootEntry) {
    return create(RootInfoSchema, {
        root: create(RootSchema, { kind: RootKind.NOTES, id: workspaceId, name: entry.isDefault ? '' : entry.rootId }),
        label: entry.label,
        isDefault: entry.isDefault,
        protected: entry.isProtected ?? false,
    });
}

const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err);

/** Runs a repo index call, turning its errors into Connect codes the way the old routes did. */
async function repoCall<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (err) {
        if (err instanceof ConnectError) {throw err;}
        const message = messageOf(err);
        const code = (err as { code?: unknown } | null)?.code;
        if (code === 'InvalidArg' || /Path traversal|^Not a file/i.test(message)) {throw new ConnectError(message, Code.InvalidArgument);}
        if (code === 'TRACKED_CONTENT_SEARCH_UNAVAILABLE') {throw new ConnectError(message, Code.FailedPrecondition);}
        if (/not found|does not exist/i.test(message)) {throw new ConnectError(message, Code.NotFound);}
        throw new ConnectError(message, Code.Internal);
    }
}

/** Explorer deletion: the native error code picks the Connect code (and stays in the message's reason). */
async function deleteCall(work: () => Promise<void>): Promise<void> {
    try {
        await work();
    } catch (err) {
        const error = err as { code?: string; message?: string };
        const message = error?.message ?? String(err);
        const code = error?.code === 'INVALID_DELETE_PATH' || err instanceof URIError ? Code.InvalidArgument
            : error?.code === 'ENTRY_NOT_FOUND' || message.startsWith('Repo not found:') ? Code.NotFound
                : error?.code === 'ENTRY_CHANGED' || error?.code === 'Closing' ? Code.Aborted
                    : Code.Internal;
        throw new ConnectError(message, code);
    }
}

function projectError(err: unknown, conflict: Code): ConnectError | unknown {
    if (err instanceof ProjectNotFoundError || err instanceof ProjectFileNotFoundError) {return new ConnectError(err.message, Code.NotFound);}
    if (err instanceof ProjectFilePathError || err instanceof RepoGroupValidationError) {
        return new ConnectError(err.message, /already exists/i.test(err.message) ? conflict : Code.InvalidArgument);
    }
    return err;
}

function projectCall<T>(work: () => T, conflict: Code = Code.InvalidArgument): T {
    try {
        return work();
    } catch (err) {
        throw projectError(err, conflict);
    }
}

async function projectCallAsync<T>(work: () => Promise<T>, conflict: Code = Code.InvalidArgument): Promise<T> {
    try {
        return await work();
    } catch (err) {
        throw projectError(err, conflict);
    }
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

const required = (value: string | undefined, name: string) => {
    if (!value) {throw new ConnectError(`${name} is required`, Code.InvalidArgument);}
    return value;
};

const clean = (p: string) => p.replace(/^\/+|\/+$/g, '');
const isAbsolutePath = (p: string) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
const nameOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const file = (init: FileInit) => create(FileSchema, init);
const timestamp = (iso?: string | number) => {
    if (iso === undefined || iso === '') {return undefined;}
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? undefined : timestampFromDate(date);
};
const TEXT_TYPES = /^(text\/|application\/(json|xml|javascript)|image\/svg\+xml)/;
const repoRevision = (content: string, binary = false) =>
    createHash('sha256').update(Buffer.from(content, binary ? 'base64' : 'utf8')).digest('hex');

/** Case-insensitive ranges of `needle` in `text`, in code points. */
function rangesOf(text: string, needle: string): { start: number; length: number }[] {
    const hit = snippetAround(text, needle, 10_000);
    return hit?.highlights ?? [];
}

interface RootOps {
    list(path: string, recursive: boolean, depth: number): Promise<{ files: File[]; truncated: boolean; rootPath?: string; storage?: { usedBytes: bigint; freeBytes?: bigint } }>;
    get(path: string): Promise<{ file: File; content: string; binary: boolean; mimeType: string }>;
    create(path: string, isDir: boolean, content: string, binary: boolean): Promise<File>;
    write(path: string, content: string, binary: boolean, baseRevision: string): Promise<File>;
    move(path: string, to: string): Promise<File>;
    pin?(path: string, pinned: boolean): Promise<File>;
    order?(path: string, order: string[]): Promise<File>;
    remove(path: string): Promise<void>;
    search(req: {
        query: string; content: boolean; path: string; caseSensitive: boolean; wholeWord: boolean; regex: boolean; limit: number;
        trackedOnly: boolean; includeUntracked: boolean; include: readonly string[]; exclude: readonly string[];
    }): Promise<{ results: SearchResult[]; truncated: boolean }>;
}

export function createFileService(deps: FileServiceDeps): ServiceImpl<typeof FileService> {
    const repoWrites = new Map<string, Promise<void>>();

    function repoRoot(id: string, showIgnored: boolean): RootOps {
        const repos = deps.repos;
        type Entry = { name: string; type: 'dir' | 'file'; size?: number; path: string; children?: Entry[] };
        const toFile = (e: Entry) => file({ path: e.path, name: e.name, isDir: e.type === 'dir', size: BigInt(e.size ?? 0) });
        const flatten = (entries: Entry[]): File[] => entries.flatMap(e => [toFile(e), ...flatten(e.children ?? [])]);
        const known = async (path = '') => {
            if (path.split(/[\\/]/).includes('..')) {throw new ConnectError('Invalid path: directory traversal not allowed', Code.InvalidArgument);}
            if (!await repos.tree.resolveRepoRoot(id)) {throw new ConnectError(`Unknown repo: ${id}`, Code.NotFound);}
        };
        const read = async (path: string) => {
            await known(path);
            return repoCall(() => repos.tree.readBlob(id, path));
        };
        const exists = async (path: string) => read(path).then(() => true, (err: unknown) => {
            if (err instanceof ConnectError && err.code === Code.NotFound) {return false;}
            if (err instanceof ConnectError && err.code === Code.InvalidArgument) {return true;} // a folder
            throw err;
        });
        const write = async (path: string, content: string, binary: boolean, baseRevision = '') => {
            if (binary) {throw new ConnectError('repo files are written as text', Code.InvalidArgument);}
            await known(path);
            const previous = repoWrites.get(id);
            let release!: () => void;
            const pending = new Promise<void>(resolve => { release = resolve; });
            repoWrites.set(id, pending);
            await previous;
            try {
                if (baseRevision) {
                    let current;
                    try {
                        current = await read(path);
                    } catch (error) {
                        throw new ConnectError(`Cannot check revision of ${path}`, Code.Aborted, undefined, undefined, error);
                    }
                    if (repoRevision(current.content, current.encoding === 'base64') !== baseRevision) {
                        throw new ConnectError(`${path} changed on disk`, Code.Aborted);
                    }
                }
                await repoCall(() => repos.tree.writeBlob(id, path, content));
                return file({ path, name: nameOf(path), size: BigInt(Buffer.byteLength(content)), revision: repoRevision(content) });
            } finally {
                release();
                if (repoWrites.get(id) === pending) {repoWrites.delete(id);}
            }
        };
        return {
            async list(path, recursive, depth) {
                await known(path);
                if (recursive) {
                    const result = await repoCall(() => repos.tree.listFilesRecursive(id, path || '.', { showIgnored }));
                    return { files: result.files.map(f => file({ path: f, name: nameOf(f) })), truncated: result.truncated };
                }
                const levels = Math.min(Math.max(depth || 1, 1), 5);
                const result = await repoCall(() => repos.tree.listDirectoryDeep(id, path || '.', levels, { showIgnored }));
                return { files: flatten(result.entries as Entry[]), truncated: result.truncated };
            },
            async get(path) {
                const blob = await read(path);
                const binary = blob.encoding === 'base64';
                const size = binary ? Buffer.from(blob.content, 'base64').length : Buffer.byteLength(blob.content);
                return { file: file({ path, name: nameOf(path), size: BigInt(size), revision: repoRevision(blob.content, binary) }), content: blob.content, binary, mimeType: blob.mimeType, invalidUtf8: blob.invalidUtf8 };
            },
            async create(path, isDir, content, binary) {
                if (isDir) {throw new ConnectError('folders can\'t be created in a repo root', Code.InvalidArgument);}
                if (await exists(path)) {throw new ConnectError(`${path} already exists`, Code.AlreadyExists);}
                return write(path, content, binary);
            },
            async write(path, content, binary, baseRevision) {
                return write(path, content, binary, baseRevision);
            },
            async move() {
                throw new ConnectError('repo files can\'t be moved here; use GitService', Code.InvalidArgument);
            },
            async remove(path) {
                if (!await repos.tree.resolveDeletionRoot(id)) {throw new ConnectError('Unknown or non-physical workspace', Code.NotFound);}
                await deleteCall(() => repos.tree.deleteEntry(id, path));
            },
            async search(req) {
                await known(req.path);
                if (!req.content) {
                    const limit = Math.min(req.limit > 0 ? req.limit : 50, 200);
                    const result = await repoCall(() => repos.tree.searchFiles(id, req.query, { limit, showIgnored, path: req.path || undefined }));
                    return {
                        results: result.results.map(r => ({ path: r.path, line: 0, text: nameOf(r.path), highlights: codePointRangesOf(r.path, r.indices ?? []), score: r.score })),
                        truncated: result.truncated,
                    };
                }
                const limit = Math.min(req.limit > 0 ? req.limit : CONTENT_SEARCH_MAX_RESULTS, CONTENT_SEARCH_MAX_RESULTS);
                const result = await repoCall(() => repos.tree.searchContent(id, req.query, {
                    path: req.path || '.', caseSensitive: req.caseSensitive, wholeWord: req.wholeWord, regex: req.regex, showIgnored,
                    fileScope: req.trackedOnly ? 'tracked' : undefined, includeUntracked: req.includeUntracked,
                    include: req.include.length > 0 ? [...req.include] : undefined, exclude: req.exclude.length > 0 ? [...req.exclude] : undefined, limit,
                }));
                // The index returns one row per hit; a line with several hits becomes one result
                // (a piece of a multi-line match stays its own).
                const byLine = new Map<string, SearchResult>();
                for (const m of result.matches) {
                    const key = `${m.path}\n${m.line}\n${m.group ?? ''}`;
                    const entry: SearchResult = byLine.get(key)
                        ?? { path: m.path, line: m.line, text: m.text, highlights: [], before: m.before ?? [], after: m.after ?? [], group: m.group };
                    entry.highlights.push(codePointRange(m.text, m.startColumn, m.endColumn));
                    byLine.set(key, entry);
                }
                return { results: [...byLine.values()], truncated: result.truncated };
            },
        };
    }

    function notesRoot(id: string, name: string): RootOps {
        const notes = deps.notes;
        const root = name || undefined;
        const page = (path: string, mtime?: number, size?: number) => file({
            path, name: nameOf(path), revision: mtime === undefined ? '' : String(mtime), updatedAt: timestamp(mtime), size: BigInt(size ?? 0),
        });
        const toFile = (n: NativeNotesTreeNode, system: string[]) => file({
            path: n.path, name: n.name, isDir: n.type !== 'page', updatedAt: timestamp(n.lastModifiedAt), system: n.type !== 'page' && system.includes(n.path),
        });
        const flatten = (nodes: NativeNotesTreeNode[], system: string[]): File[] =>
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
                    const find = (list: NativeNotesTreeNode[]): NativeNotesTreeNode | undefined => {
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
                // Binary content is an attachment (image or PDF): stored under the
                // root's attachment folder with a fresh name; the answer says where.
                if (binary) {
                    if (isDir) {throw new ConnectError('an attachment is a file', Code.InvalidArgument);}
                    const saved = await notesCall(() => notes.saveAttachment(id, path, Buffer.from(content, 'base64'), root));
                    return file({ path: saved.path, name: nameOf(saved.path), size: BigInt(Buffer.from(content, 'base64').length) });
                }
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
        const ops = deps.projectFiles;
        const toFile = (e: ProjectFileEntry, pinned: readonly string[]) => file({
            path: e.path, name: e.name, isDir: e.type === 'folder', size: BigInt(e.size ?? 0),
            revision: e.type === 'folder' ? '' : e.modifiedAt, updatedAt: timestamp(e.modifiedAt), pinned: pinned.includes(e.path),
        });
        const entryOf = (path: string) => {
            const found = projectCall(() => ops.entry(id, path));
            return found ? toFile(found.entry, found.pinned ? [found.entry.path] : []) : undefined;
        };
        const mustEntry = (path: string) => {
            const found = entryOf(path);
            if (!found) {throw new ConnectError(`${path} not found`, Code.NotFound);}
            return found;
        };
        const put = (path: string, content: string, binary: boolean) => {
            const written = projectCall(() => ops.write(id, path, binary ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf8')));
            return mustEntry(written.path);
        };
        const walk = (path: string) => {
            const all = projectCall(() => ops.walk(id, path));
            return all.entries.map(e => toFile(e, all.pinnedFiles));
        };
        return {
            async list(path, recursive) {
                if (recursive) {return { files: walk(path), truncated: false };}
                const here = projectCall(() => ops.list(id, path));
                return {
                    files: here.entries.map(e => toFile(e, here.pinnedFiles)), truncated: false, rootPath: here.root,
                    storage: { usedBytes: BigInt(here.storage.usedBytes), freeBytes: here.storage.freeBytes === undefined ? undefined : BigInt(here.storage.freeBytes) },
                };
            },
            async get(path) {
                const found = mustEntry(path);
                if (found.isDir) {throw new ConnectError(`${path} is a folder`, Code.InvalidArgument);}
                const { absolute } = projectCall(() => ops.read(id, path));
                const mimeType = projectFileMimeType(absolute);
                const bytes = await fs.promises.readFile(absolute);
                const binary = !TEXT_TYPES.test(mimeType);
                return { file: found, content: binary ? bytes.toString('base64') : bytes.toString('utf8'), binary, mimeType };
            },
            async create(path, isDir, content, binary) {
                if (entryOf(path)) {throw new ConnectError(`${path} already exists`, Code.AlreadyExists);}
                if (isDir) {return mustEntry(projectCall(() => ops.createFolder(id, path)).path);}
                return put(path, content, binary);
            },
            async write(path, content, binary, baseRevision) {
                if (baseRevision && mustEntry(path).revision !== baseRevision) {
                    throw new ConnectError(`${path} changed since revision ${baseRevision}`, Code.Aborted);
                }
                return put(path, content, binary);
            },
            async move(path, to) {
                const moved = await projectCallAsync(() => ops.move(id, path, to), Code.AlreadyExists);
                return mustEntry(moved.to);
            },
            async pin(path, pinned) {
                await projectCallAsync(() => ops.pin(id, path, pinned));
                return mustEntry(path);
            },
            async remove(path) {
                await projectCallAsync(() => ops.remove(id, path));
            },
            async search(req) {
                if (req.content) {throw new ConnectError('project files are searched by name', Code.InvalidArgument);}
                const limit = Math.min(req.limit > 0 ? req.limit : 50, 500);
                const results = walk(clean(req.path)).filter(f => !f.isDir).flatMap(f => {
                    const highlights = rangesOf(f.name, req.query);
                    return highlights.length > 0 ? [{ path: f.path, line: 0, text: f.name, highlights }] : [];
                });
                return { results: results.slice(0, limit), truncated: results.length > limit };
            },
        };
    }

    /** Notes keep absolute paths (plans and skill files outside the notes folder); other roots are relative. */
    const pathIn = (root: Root | undefined, p: string) => (root?.kind === RootKind.NOTES && isAbsolutePath(p) ? p : clean(p));

    function opsFor(root: Root | undefined, showIgnored = false): RootOps {
        if (root?.kind === RootKind.SERVER) {throw new ConnectError('the server root is read-only: ListFiles and GetFile only', Code.InvalidArgument);}
        const id = required(root?.id, 'root.id');
        switch (root?.kind) {
            case RootKind.REPO: return repoRoot(id, showIgnored);
            case RootKind.NOTES: return notesRoot(id, root.name);
            case RootKind.PROJECT_FILES: return projectFilesRoot(id);
            case RootKind.PROJECT: throw new ConnectError('project roots are searched only (SearchFiles)', Code.InvalidArgument);
            default: throw new ConnectError('root.kind is required', Code.InvalidArgument);
        }
    }

    /** SearchFiles on a project root: every live member repo, member-tagged rows plus a summary. */
    async function searchProject(req: Parameters<NonNullable<ServiceImpl<typeof FileService>['searchFiles']>>[0], signal: AbortSignal) {
        const search = deps.projectSearch;
        if (!search) {throw new ConnectError('project search is not served here', Code.Unimplemented);}
        const projectId = required(req.root?.id, 'root.id');
        const query = required(req.query, 'query');
        try {
            if (!req.content) {
                const res = await search.searchNames(projectId, query, { limit: req.limit, showIgnored: req.showIgnored });
                const { results, status, memberCount, searchableMemberCount, searchedMemberCount, unavailableMemberCount, failedMemberCount } = res;
                return {
                    results: results.map(r => ({ path: r.path, line: 0, text: nameOf(r.path), highlights: codePointRangesOf(r.path, r.indices ?? []), score: r.score, repoId: r.workspaceId, repoName: r.repoName })),
                    truncated: false,
                    project: { status, memberCount, searchableMemberCount, searchedMemberCount, unavailableMemberCount, failedMemberCount },
                };
            }
            const res = await search.searchContent(projectId, query, {
                caseSensitive: req.caseSensitive, wholeWord: req.wholeWord, regex: req.regex, includeUntracked: req.includeUntracked,
                ...(req.trackedOnly ? { fileScope: 'tracked' as const } : {}),
                ...(req.include.length > 0 ? { include: [...req.include] } : {}),
                ...(req.exclude.length > 0 ? { exclude: [...req.exclude] } : {}),
                limit: Math.max(req.limit, 0),
                signal,
            });
            const results: SearchResult[] = [];
            for (const member of res.members) {
                // One row per line (a multi-line piece stays its own), like a repo root.
                const byLine = new Map<string, SearchResult>();
                for (const m of member.matches) {
                    const key = `${m.path}\n${m.line}\n${m.group ?? ''}`;
                    const entry: SearchResult = byLine.get(key) ?? {
                        path: m.path, line: m.line, text: m.text, highlights: [], before: m.before ?? [], after: m.after ?? [], group: m.group,
                        repoId: member.workspaceId, repoName: member.repoName,
                    };
                    entry.highlights.push(codePointRange(m.text, m.startColumn, m.endColumn));
                    byLine.set(key, entry);
                }
                results.push(...byLine.values());
            }
            return {
                results,
                truncated: res.truncated,
                project: {
                    status: res.status,
                    memberCount: res.memberCount,
                    searchableMemberCount: res.searchableMemberCount,
                    searchedMemberCount: res.searchedMemberCount,
                    unavailableMemberCount: res.unavailableMemberCount,
                    failedMemberCount: res.failedMemberCount,
                    members: res.members.map(m => ({ repoId: m.workspaceId, repoName: m.repoName, totalMatches: m.totalMatches, truncated: m.truncated })),
                    failures: res.failures.map(f => ({ repoId: f.workspaceId, repoName: f.repoName, reason: f.reason, message: f.message })),
                    totalMatches: res.totalMatches,
                    limit: res.limit,
                },
            };
        } catch (err) {
            if (err instanceof ProjectSearchNotFoundError) {throw new ConnectError(err.message, Code.NotFound);}
            if (err instanceof RepoGroupContentSearchAbortedError) {throw new ConnectError(err.message, Code.Canceled);}
            // A bad regex or glob is the caller's mistake (the addon reports InvalidArg).
            if ((err as { code?: unknown } | null)?.code === 'InvalidArg') {
                throw new ConnectError(err instanceof Error ? err.message : String(err), Code.InvalidArgument);
            }
            throw err;
        }
    }

    const previewsOf = (): FilePreviewOps => {
        if (!deps.previews) {throw new ConnectError('file previews are not served here', Code.Unimplemented);}
        return deps.previews;
    };

    /** GetFile with a view: a preview, a stat, an HTML check or the on-disk spelling, of a repo (or project) path. */
    async function viewFile(req: GetFileRequest): Promise<MessageInitShape<typeof FilePreviewSchema>> {
        if (req.root?.kind !== RootKind.REPO) {throw new ConnectError('file views take a repo root', Code.InvalidArgument);}
        const repoId = required(req.root.id, 'root.id');
        const path = required(req.path, 'path');
        if (req.view === FileView.IDENTITY) {
            return { path: await repoActionCall(() => repoFileIdentity(deps.repos.tree, repoId, path)) };
        }
        const previews = previewsOf();
        if (req.view === FileView.PREVIEW) {return previewCall(async () => toPreviewFile(await previews.preview(repoId, path, req.lines)));}
        if (req.view === FileView.HTML) {return { path: await previewCall(() => previews.resolveHtml(repoId, path)) };}
        const res = await previewCall(() => previews.resolve(repoId, path));
        return {
            kind: res.type === 'directory' ? PreviewKind.DIRECTORY : PreviewKind.FILE,
            path: res.path, resolvedRepoId: res.resolvedWorkspaceId, name: res.fileName, size: BigInt(res.size),
        };
    }


    const notesRootsFor = (kind: RootKind): NotesRootOps => {
        if (kind !== RootKind.NOTES) {throw new ConnectError('only notes roots are named', Code.InvalidArgument);}
        if (!deps.notesRoots) {throw new ConnectError('notes roots are not served here', Code.Unimplemented);}
        return deps.notesRoots;
    };

    const noteChats = (): NoteChatOps => {
        if (!deps.noteChats) {throw new ConnectError('note chat bindings are not served here', Code.Unimplemented);}
        return deps.noteChats;
    };
    const noteChatWorkspace = (root: Root | undefined): string => {
        if (root?.kind !== RootKind.NOTES) {throw new ConnectError('note chats are on notes roots', Code.InvalidArgument);}
        return required(root.id, 'root.id');
    };
    function updateNoteChat(root: Root | undefined, rawPath: string, chatId: string): File {
        const workspaceId = noteChatWorkspace(root);
        const path = normalizeRelativeNotePath(rawPath);
        if (!path) {throw new ConnectError('path must be a relative note or folder path', Code.InvalidArgument);}
        const id = chatId.trim();
        if (!id) {
            noteChats().unbind(workspaceId, path);
            return file({ path, name: nameOf(path) });
        }
        const bound = noteChats().bind(workspaceId, path, id);
        return file({ path, name: nameOf(path), noteChat: { chatId: bound.taskId, createdAt: timestamp(bound.createdAt) } });
    }

    const taskFiles = deps.tasks ? createTaskFiles(deps.tasks) : undefined;
    const tasksOf = (root: Root | undefined) => {
        if (root?.kind !== RootKind.TASKS) {return undefined;}
        if (!taskFiles) {throw new ConnectError('task roots are not served here', Code.Unimplemented);}
        return taskFiles;
    };

    const artifactsOf = (root: Root | undefined): ArtifactFiles | undefined => {
        if (root?.kind !== RootKind.ARTIFACTS) {return undefined;}
        if (!deps.artifacts) {throw new ConnectError('artifacts roots are not served here', Code.Unimplemented);}
        return deps.artifacts;
    };

    return {
        async listFiles(req, ctx) {
            const artifacts = artifactsOf(req.root);
            if (artifacts) {return artifacts.listFiles(req);}
            if (req.root?.kind === RootKind.SERVER) {
                const listed = await serverFsCall(() => browseServerFolder(req.path, req.showHidden));
                return {
                    files: listed.entries.map(e => file({ path: `${listed.path.replace(/[\\/]+$/, '')}/${e.name}`.replace(/\\/g, '/'), name: e.name, isDir: true, isGitRepo: e.isGitRepo })),
                    rootPath: listed.path,
                    parent: listed.parent ?? '',
                    drives: listed.drives ?? [],
                    browseRoots: listed.browseRoots ?? [],
                };
            }
            const tasks = tasksOf(req.root);
            if (tasks) {return tasks.listFiles(req, ctx);}
            if (req.noteChats) {
                const workspaceId = noteChatWorkspace(req.root);
                const files = Object.entries(noteChats().list(workspaceId)).map(([path, b]) => file({
                    path, name: nameOf(path), noteChat: { chatId: b.taskId, createdAt: timestamp(b.createdAt) },
                }));
                return { files, truncated: false };
            }
            return opsFor(req.root, req.showIgnored).list(clean(req.path), req.recursive, req.depth);
        },
        async getFile(req, ctx) {
            if (req.view !== FileView.UNSPECIFIED) {return { preview: await viewFile(req) };}
            const artifacts = artifactsOf(req.root);
            if (artifacts) {return artifacts.getFile(req);}
            if (req.root?.kind === RootKind.SERVER) {
                const read = await serverFsCall(() => readTrustedServerFile(required(req.path, 'path'), deps.serverFs));
                return {
                    file: file({ path: read.path, name: nameOf(read.path.replace(/\\/g, '/')), size: BigInt(read.size) }),
                    content: read.content,
                    binary: read.encoding === 'base64',
                    mimeType: read.mimeType,
                };
            }
            const tasks = tasksOf(req.root);
            if (tasks) {return tasks.getFile(req, ctx);}
            return opsFor(req.root).get(required(pathIn(req.root, req.path), 'path'));
        },
        async createFile(req, ctx) {
            const artifacts = artifactsOf(req.root);
            if (artifacts) {return artifacts.createFile(req);}
            const tasks = tasksOf(req.root);
            if (tasks) {return tasks.createFile(req, ctx);}
            return { file: await opsFor(req.root).create(required(clean(req.path), 'path'), req.isDir, req.content, req.binary) };
        },
        async updateFile(req, ctx) {
            const artifacts = artifactsOf(req.root);
            if (artifacts) {return artifacts.updateFile(req);}
            const tasks = tasksOf(req.root);
            if (tasks) {return tasks.updateFile(req, ctx);}
            const ops = opsFor(req.root);
            const mask = req.updateMask?.paths ?? [];
            // A notes folder order may name the root itself ("").
            let path = mask.length === 1 && mask[0] === 'order' ? pathIn(req.root, req.path) : required(pathIn(req.root, req.path), 'path');
            if (mask.length === 0) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            const unknown = mask.filter(f => !['content', 'path', 'pinned', 'order', 'note_chat'].includes(f));
            if (unknown.length > 0) {throw new ConnectError(`can't update ${unknown.join(', ')}`, Code.InvalidArgument);}
            if (mask.includes('note_chat')) {
                if (mask.length > 1) {throw new ConnectError('note_chat is updated on its own', Code.InvalidArgument);}
                return { file: updateNoteChat(req.root, req.path, req.file?.noteChat?.chatId ?? '') };
            }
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
            const artifacts = artifactsOf(req.root);
            if (artifacts) {return artifacts.deleteFile();}
            const tasks = tasksOf(req.root);
            if (tasks) {return tasks.deleteFile(req, ctx);}
            await opsFor(req.root).remove(required(clean(req.path), 'path'));
            return {};
        },
        async searchFiles(req, ctx) {
            if (req.root?.kind === RootKind.PROJECT) {return searchProject(req, ctx.signal);}
            const artifacts = artifactsOf(req.root);
            if (artifacts) {return artifacts.searchFiles();}
            const tasks = tasksOf(req.root);
            if (tasks) {return tasks.searchFiles(req, ctx);}
            return opsFor(req.root, req.showIgnored).search({ ...req, query: required(req.query, 'query') });
        },
        async replaceText(req) {
            if (req.root?.kind !== RootKind.REPO) {throw new ConnectError('text is replaced in repo roots', Code.InvalidArgument);}
            const repoId = required(req.root.id, 'root.id');
            const result = await repoActionCall(() => replaceRepoText(deps.repos.tree, repoId, req.query, req.replacement, req.files.map(f => ({
                path: f.path,
                targets: f.targets.map(t => ({ line: t.line, text: t.text, startColumn: t.startColumn, endColumn: t.endColumn })),
            })), { caseSensitive: req.caseSensitive, wholeWord: req.wholeWord, regex: req.regex, preserveCase: req.preserveCase }));
            return {
                replacedMatches: result.replacedMatches,
                replacedFiles: result.replacedFiles,
                skipped: result.skipped.map(s => ({ path: s.path, reason: s.reason, message: s.message })),
            };
        },
        async runCanvas(req, ctx) {
            const artifacts = artifactsOf(req.root);
            if (!artifacts) {throw new ConnectError('canvases run in an artifacts root', Code.InvalidArgument);}
            return artifacts.runCanvas(req, ctx);
        },
        async revealFile(req) {
            if (req.root?.kind !== RootKind.REPO) {throw new ConnectError('files are revealed from repo roots', Code.InvalidArgument);}
            const repoId = required(req.root.id, 'root.id');
            await repoActionCall(() => revealRepoFile(deps.repos.tree, repoId, required(req.path, 'path')));
            return {};
        },
        async listRoots(req) {
            const roots = notesRootsFor(req.kind);
            const id = required(req.id, 'id');
            const listed = await notesRootCall(() => roots.list(id));
            return { roots: listed.roots.map(entry => toNotesRootInfo(id, entry)), maxAdditional: listed.maxAdditionalRoots };
        },
        async createRoot(req) {
            const roots = notesRootsFor(req.kind);
            const id = required(req.id, 'id');
            const entry = await notesRootCall(() => roots.add(id, required(req.path, 'path')));
            return { root: toNotesRootInfo(id, entry) };
        },
        async deleteRoot(req) {
            const roots = notesRootsFor(req.root?.kind ?? RootKind.UNSPECIFIED);
            const id = required(req.root?.id, 'root.id');
            const name = req.root?.name ?? '';
            if (!name || name === DEFAULT_ROOT_ID) {throw new ConnectError('Cannot remove the default managed root.', Code.InvalidArgument);}
            await notesRootCall(() => roots.remove(id, name));
            return {};
        },
    };
}

export function registerFileService(router: ConnectRouter, deps: FileServiceDeps): void {
    router.service(FileService, createFileService(deps));
}
