/**
 * Project (repo group) file-name and text search over FileService on a
 * project root, aimed at the project's owning server (and through the same
 * fetch) as the `CocClient` the caller holds. Answers in the REST-era
 * `/api/repo-groups/:id/search` and `/search/content` shapes; Connect errors
 * throw as `Error`s carrying the server's message and the HTTP `status` the
 * old route sent (404 unknown project, 400 bad query or regex); a cancelled
 * call throws an `AbortError`, like an aborted fetch.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { FileService, createProjectSearchFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { ExplorerContentSearchOptions, ExplorerRepoGroupContentSearchResponse, ExplorerRepoGroupSearchResponse, ExplorerSearchOptions } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from './rpc';

type Signal = { signal?: AbortSignal };

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.NotFound]: 404,
    [Code.FailedPrecondition]: 409,
    [Code.Unimplemented]: 404,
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

export function projectSearch(client: Pick<CocClient, 'options'>) {
    const { baseUrl, apiBasePath, fetch } = client.options;
    const search = createProjectSearchFacade(createRpcClient(FileService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch }));
    return {
        searchFiles: (projectId: string, query: string, options?: ExplorerSearchOptions & Signal): Promise<ExplorerRepoGroupSearchResponse> =>
            call(() => search.searchFiles(projectId, query, options)),
        searchContent: (projectId: string, query: string, options?: ExplorerContentSearchOptions & Signal): Promise<ExplorerRepoGroupContentSearchResponse> =>
            call(() => search.searchContent(projectId, query, options) as Promise<ExplorerRepoGroupContentSearchResponse>),
    };
}
