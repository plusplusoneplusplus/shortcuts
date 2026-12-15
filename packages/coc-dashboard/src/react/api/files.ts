/**
 * Repo files (Explorer tree, Quick Open listing and search, content search,
 * reads, writes, deletes) and project files over `FileService`, aimed at the
 * same server (and through the same fetch) as the clone-aware `CocClient` the
 * caller holds.
 *
 * `repoFiles(client)` keeps the old `client.explorer` method names and
 * answers (`ExplorerTreeResponse`, `ExplorerBlobResponse`, ...);
 * `projectFiles(client)` keeps the old project files answers. Connect errors
 * throw as `Error`s carrying the server's message and the HTTP `status` the
 * old route sent (404 missing, 400 bad request, 409 conflict); a cancelled
 * call throws an `AbortError`, like an aborted fetch.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { FileService, createProjectFilesFacade, createRepoFilesFacade, createServerFilesFacade, type BrowseFoldersJson, type ReplaceFileJson, type ReplaceOptionsJson } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { ExplorerBlobResponse, ExplorerContentSearchOptions, ExplorerContentReplaceResponse, ExplorerContentSearchResponse, ExplorerDeleteResponse, ExplorerFilesOptions, ExplorerFilesResponse, ExplorerSearchOptions, ExplorerSearchResponse, ExplorerTreeOptions, ExplorerTreeResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from './rpc';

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

/** The server's own file system: the repo folder picker and trusted read-only reads. */
export function serverFiles(client: Pick<CocClient, 'options'>) {
    return serverFilesAt(targetOf(client));
}

/** {@link serverFiles} for a server named by its API base (`<origin>/api`) rather than a client. */
export function serverFilesAt(target: { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> }) {
    const files = createServerFilesFacade(createRpcClient(FileService, target));
    return {
        browseFolders: (path: string, options?: { showHidden?: boolean } & Signal): Promise<BrowseFoldersJson> => call(() => files.browseFolders(path, options)),
        readTrustedBlob: (path: string, options?: Signal): Promise<ExplorerBlobResponse> => call(() => files.readTrustedBlob(path, options)),
    };
}

export function projectFiles(client: Pick<CocClient, 'options'>) {
    const files = createProjectFilesFacade(createRpcClient(FileService, targetOf(client)));
    return {
        list: (projectId: string, folder: string) => call(() => files.list(projectId, folder)),
        write: (projectId: string, path: string, contentBase64: string) => call(() => files.write(projectId, path, contentBase64)),
        createFolder: (projectId: string, path: string) => call(() => files.createFolder(projectId, path)),
        move: (projectId: string, from: string, to: string) => call(() => files.move(projectId, from, to)),
        pin: (projectId: string, path: string, pinned: boolean) => call(() => files.pin(projectId, path, pinned)),
        remove: (projectId: string, path: string) => call(() => files.remove(projectId, path)),
    };
}
