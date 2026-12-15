/**
 * Repo groups (projects) over ProjectService: create, read, edit, delete,
 * thread marks and the exclusive-writer access snapshot, aimed at the same
 * server (and through the same fetch) as the `CocClient` the caller holds.
 * Answers in the REST-era `/api/repo-groups` shapes; Connect errors throw as
 * `Error`s carrying the server's message and the HTTP `status` the old route
 * sent (404 unknown project, 400 bad input, 409 conflict).
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ProjectService, RepoAccessSchema, createRepoGroupsFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.NotFound]: 404,
    [Code.AlreadyExists]: 409,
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
        // Exclusive-writer conflicts come back as RepoAccess details, one per repo.
        const conflicts = error.findDetails(RepoAccessSchema).flatMap(repo => repo.writers.map(w => ({
            workspaceId: repo.repoId,
            ...(w.repoId ? { writerWorkspaceId: w.repoId } : {}),
            writerGroupId: w.projectId,
            writerGroupName: w.projectName,
            writerGroupLink: `#repos/${encodeURIComponent(w.projectId)}`,
            reason: w.reason,
        })));
        throw Object.assign(new Error(error.rawMessage || error.message), {
            status: STATUS[error.code] ?? 500,
            code: Code[error.code],
            ...(conflicts.length ? { details: { conflicts } } : {}),
        });
    }
}

type Facade = ReturnType<typeof createRepoGroupsFacade>;

export function repoGroupsApi(client: Pick<CocClient, 'options'>) {
    const { baseUrl, apiBasePath, fetch } = client.options;
    const groups = createRepoGroupsFacade(createRpcClient(ProjectService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch }));
    return {
        get: (...a: Parameters<Facade['get']>) => call(() => groups.get(...a)),
        update: (...a: Parameters<Facade['update']>) => call(() => groups.update(...a)),
        create: (...a: Parameters<Facade['create']>) => call(() => groups.create(...a)),
        delete: (...a: Parameters<Facade['delete']>) => call(() => groups.delete(...a)),
        updateThreads: (...a: Parameters<Facade['updateThreads']>) => call(() => groups.updateThreads(...a)),
        access: (...a: Parameters<Facade['access']>) => call(() => groups.access(...a)),
    };
}

export type RepoGroupsApi = ReturnType<typeof repoGroupsApi>;
