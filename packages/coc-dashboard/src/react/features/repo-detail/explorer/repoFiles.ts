/**
 * Repo files (Explorer tree, Quick Open listing and search, content search,
 * reads, writes, deletes) and the server's own files over `FileService`, aimed at the
 * same server (and through the same fetch) as the clone-aware `CocClient` the
 * caller holds.
 *
 * `repoFiles(client)` keeps the old `client.explorer` method names and
 * answers (`ExplorerTreeResponse`, `ExplorerBlobResponse`, ...). Connect errors
 * throw as `Error`s carrying the server's message and the HTTP `status` the
 * old route sent (404 missing, 400 bad request, 409 conflict); a cancelled
 * call throws an `AbortError`, like an aborted fetch.
 */

import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { FileService, FileView, RootKind, type File, type GetFileResponse, type ListFilesResponse } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '../../../api/coc-client';
import type { ExplorerBlobResponse, ExplorerContentSearchOptions, ExplorerContentReplaceResponse, ExplorerContentSearchResponse, ExplorerDeleteResponse, ExplorerFilesOptions, ExplorerFilesResponse, ExplorerSearchOptions, ExplorerSearchResponse, ExplorerTreeOptions, ExplorerTreeResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from '../../../api/rpc';
import { utf16Offset } from '../../../repos/projectRpc';

export interface RepoTreeEntry {
    name: string;
    type: 'file' | 'dir';
    size?: number;
    path: string;
    children?: RepoTreeEntry[];
}

export interface RepoContentMatch {
    path: string;
    line: number;
    text: string;
    /** UTF-16 offsets in `text`. */
    startColumn: number;
    endColumn: number;
    group?: number;
    before: string[];
    after: string[];
}

export interface RepoContentSearchOptions {
    path?: string;
    caseSensitive?: boolean;
    wholeWord?: boolean;
    regex?: boolean;
    showIgnored?: boolean;
    fileScope?: 'tracked';
    includeUntracked?: boolean;
    include?: string[];
    exclude?: string[];
    limit?: number;
}

const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const relative = (p?: string) => (p === undefined || p === '.' || p === './' ? '' : p.replace(/^\.\//, ''));

/** Rebuilds nested tree entries from a depth-first listing (each folder before its contents). */
function repoTreeOf(files: readonly File[], base: string): RepoTreeEntry[] {
    const top: RepoTreeEntry[] = [];
    const folders = new Map<string, RepoTreeEntry>();
    for (const f of files) {
        const entry: RepoTreeEntry = f.isDir
            ? { name: f.name, type: 'dir', path: f.path }
            : { name: f.name, type: 'file', size: Number(f.size), path: f.path };
        const parent = parentOf(f.path);
        const holder = parent !== base ? folders.get(parent) : undefined;
        if (holder) {(holder.children ??= []).push(entry);} else {top.push(entry);}
        if (f.isDir) {folders.set(f.path, entry);}
    }
    return top;
}

function createRepoFilesFacade(rpc: Client<typeof FileService>) {
    const root = (repoId: string) => ({ kind: RootKind.REPO, id: repoId });

    return {
        async tree(repoId: string, options: { path?: string; depth?: number; showIgnored?: boolean } & Signal = {}) {
            const path = relative(options.path);
            const res = await rpc.listFiles(
                { root: root(repoId), path, depth: options.depth ?? 1, showIgnored: options.showIgnored ?? false },
                { signal: options.signal },
            );
            const entries = repoTreeOf(res.files, path);
            // A deep listing gives every listed folder its (possibly empty) children.
            if ((options.depth ?? 1) > 1) {
                const fill = (list: RepoTreeEntry[], level: number) => {
                    for (const e of list) {
                        if (e.type !== 'dir' || level >= (options.depth ?? 1)) {continue;}
                        e.children ??= [];
                        fill(e.children, level + 1);
                    }
                };
                fill(entries, 1);
            }
            return { entries, truncated: res.truncated };
        },

        async listFiles(repoId: string, options: { path?: string; showIgnored?: boolean } & Signal = {}) {
            const res = await rpc.listFiles(
                { root: root(repoId), path: relative(options.path), recursive: true, showIgnored: options.showIgnored ?? false },
                { signal: options.signal },
            );
            return { files: res.files.map(f => f.path), truncated: res.truncated };
        },

        async searchFiles(repoId: string, query: string, options: { limit?: number; showIgnored?: boolean; path?: string } & Signal = {}) {
            const res = await rpc.searchFiles(
                { root: root(repoId), query, path: options.path ?? '', limit: options.limit ?? 0, showIgnored: options.showIgnored ?? false },
                { signal: options.signal },
            );
            return {
                results: res.results.map(r => ({
                    path: r.path,
                    score: r.score,
                    indices: r.highlights.flatMap(h => {
                        const out: number[] = [];
                        for (let cp = h.start; cp < h.start + h.length; cp++) {out.push(utf16Offset(r.path, cp));}
                        return out;
                    }),
                })),
                truncated: res.truncated,
            };
        },

        async searchContent(repoId: string, query: string, options: RepoContentSearchOptions & Signal = {}) {
            const res = await rpc.searchFiles({
                root: root(repoId), query, content: true, path: relative(options.path),
                caseSensitive: options.caseSensitive ?? false, wholeWord: options.wholeWord ?? false, regex: options.regex ?? false,
                showIgnored: options.showIgnored ?? false, trackedOnly: options.fileScope === 'tracked',
                includeUntracked: options.includeUntracked ?? false, include: options.include ?? [], exclude: options.exclude ?? [],
                limit: options.limit ?? 0,
            }, { signal: options.signal });
            const matches: RepoContentMatch[] = res.results.flatMap(r => r.highlights.map(h => ({
                path: r.path, line: r.line, text: r.text,
                startColumn: utf16Offset(r.text, h.start), endColumn: utf16Offset(r.text, h.start + h.length),
                ...(r.group !== undefined ? { group: r.group } : {}),
                before: [...r.before], after: [...r.after],
            })));
            return { matches, truncated: res.truncated };
        },

        async readBlob(repoId: string, path: string, options: Signal = {}) {
            const res = await rpc.getFile({ root: root(repoId), path }, { signal: options.signal });
            return { content: res.content, encoding: res.binary ? 'base64' as const : 'utf-8' as const, mimeType: res.mimeType };
        },

        async writeBlob(repoId: string, path: string, content: string) {
            await rpc.updateFile({ root: root(repoId), path, content, updateMask: { paths: ['content'] } });
            return { success: true };
        },

        async deleteEntry(repoId: string, path: string) {
            await rpc.deleteFile({ root: root(repoId), path });
            return { success: true as const };
        },

        /** Rewrite the matched spans a content search returned (`POST /api/repos/:id/search/replace`). */
        async replaceContent(repoId: string, query: string, replacement: string, files: ReplaceFileJson[], options: ReplaceOptionsJson = {}) {
            const res = await rpc.replaceText({
                root: root(repoId), query, replacement, files,
                caseSensitive: options.caseSensitive === true, wholeWord: options.wholeWord === true,
                regex: options.regex === true, preserveCase: options.preserveCase === true,
            });
            return {
                replacedMatches: res.replacedMatches,
                replacedFiles: res.replacedFiles,
                skipped: res.skipped.map(s => ({ path: s.path, reason: s.reason as ReplaceSkipJson['reason'], message: s.message })),
            };
        },

        /** Show the file in the server's OS file manager (`GET /api/repos/:id/reveal`). */
        async reveal(repoId: string, path: string): Promise<void> {
            await rpc.revealFile({ root: root(repoId), path });
        },

        /** The repo-relative path as the repo's file system spells it (`GET /api/repos/:id/file-identity`). */
        async fileIdentity(repoId: string, path: string, options: Signal & { timeoutMs?: number } = {}): Promise<{ path: string }> {
            const res = await rpc.getFile({ root: root(repoId), path, view: FileView.IDENTITY }, { signal: options.signal, timeoutMs: options.timeoutMs });
            return { path: res.preview?.path ?? '' };
        },
    };
}

export interface ReplaceTargetJson { line: number; text: string; startColumn: number; endColumn: number }
export interface ReplaceFileJson { path: string; targets: ReplaceTargetJson[] }
export interface ReplaceOptionsJson { caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean; preserveCase?: boolean }
export interface ReplaceSkipJson { path: string; reason: 'stale' | 'missing' | 'unreadable'; message: string }


type Signal = { signal?: AbortSignal };

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.PermissionDenied]: 404,
    [Code.NotFound]: 404,
    [Code.AlreadyExists]: 409,
    [Code.Aborted]: 409,
    [Code.FailedPrecondition]: 409,
    [Code.Unavailable]: 503,
};

async function call<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (!(error instanceof ConnectError)) {throw error;}
        if (error.code === Code.Canceled) {
            throw Object.assign(new Error(error.rawMessage || 'The operation was aborted'), { name: 'AbortError' });
        }
        throw Object.assign(new Error(error.rawMessage || error.message), { status: STATUS[error.code] ?? 500, code: Code[error.code] });
    }
}

function targetOf(client: Pick<CocClient, 'options'>): { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

export function repoFiles(client: Pick<CocClient, 'options'>) {
    const repo = createRepoFilesFacade(createRpcClient(FileService, targetOf(client)));
    return {
        tree: (repoId: string, options?: ExplorerTreeOptions): Promise<ExplorerTreeResponse> => call(() => repo.tree(repoId, options)),
        listFiles: (repoId: string, options?: ExplorerFilesOptions & Signal): Promise<ExplorerFilesResponse> => call(() => repo.listFiles(repoId, options)),
        searchFiles: (repoId: string, query: string, options?: ExplorerSearchOptions & Signal): Promise<ExplorerSearchResponse> =>
            call(() => repo.searchFiles(repoId, query, options)),
        searchContent: (repoId: string, query: string, options?: ExplorerContentSearchOptions & Signal): Promise<ExplorerContentSearchResponse> =>
            call(() => repo.searchContent(repoId, query, options)),
        readBlob: (repoId: string, path: string, options?: Signal): Promise<ExplorerBlobResponse> => call(() => repo.readBlob(repoId, path, options)),
        writeBlob: (repoId: string, path: string, content: string): Promise<{ success: boolean }> => call(() => repo.writeBlob(repoId, path, content)),
        deleteEntry: (repoId: string, path: string): Promise<ExplorerDeleteResponse> => call(() => repo.deleteEntry(repoId, path)),
        replaceContent: (repoId: string, query: string, replacement: string, files: ReplaceFileJson[], options?: ReplaceOptionsJson): Promise<ExplorerContentReplaceResponse> =>
            call(() => repo.replaceContent(repoId, query, replacement, files, options)),
        reveal: (repoId: string, path: string): Promise<void> => call(() => repo.reveal(repoId, path)),
        fileIdentity: (repoId: string, path: string, options?: Signal & { timeoutMs?: number }): Promise<{ path: string }> =>
            call(() => repo.fileIdentity(repoId, path, options)),
    };
}

/**
 * The server's own file system (FileService on a SERVER root): the repo
 * folder picker's listings and trusted read-only reads, as proto answers.
 */
export function serverFiles(client: Pick<CocClient, 'options'>) {
    return serverFilesAt(targetOf(client));
}

/** {@link serverFiles} for a server named by its API base (`<origin>/api`) rather than a client. */
export function serverFilesAt(target: { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> }) {
    const rpc = createRpcClient(FileService, target);
    const root = { kind: RootKind.SERVER };
    return {
        /** A folder's subfolders, plus the parent, drives and browse roots. */
        listFolders: (path: string, options: { showHidden?: boolean } & Signal = {}): Promise<ListFilesResponse> =>
            call(() => rpc.listFiles({ root, path, showHidden: options.showHidden === true }, { signal: options.signal })),
        readFile: (path: string, options: Signal = {}): Promise<GetFileResponse> => call(() => rpc.getFile({ root, path }, { signal: options.signal })),
    };
}
