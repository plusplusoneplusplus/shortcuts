/**
 * Project (repo group) chat feed and Pull all, aimed at the project's owning
 * server (and through the same fetch) as the `CocClient` the caller holds.
 * The feed is ChatService.ListChats with `project_feed`; Pull all is
 * GitService.Run with `pull_all`. Answers in the REST-era
 * `/api/repo-groups/:id/chats` and `/git/pull-all` shapes; Connect errors
 * throw as `Error`s carrying the server's message and the HTTP `status` the
 * old route sent (404 unknown project, 400 bad query, 409 + code
 * `STALE_CURSOR` for a stale cursor); a cancelled call throws an
 * `AbortError`, like an aborted fetch.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ChatService, GitService, createProjectActivityFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { RepoGroupChatFeedQuery, RepoGroupChatFeedResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from './rpc';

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
        const code = error.code === Code.FailedPrecondition ? 'STALE_CURSOR' : Code[error.code];
        throw Object.assign(new Error(error.rawMessage || error.message), { status: STATUS[error.code] ?? 500, code });
    }
}

export interface ProjectPullResult {
    workspaceId: string;
    name?: string;
    outcome: string;
    message?: string;
    updated?: boolean;
}

export function projectActivity(client: Pick<CocClient, 'options'>) {
    const { baseUrl, apiBasePath, fetch } = client.options;
    const apiBase = `${baseUrl ?? ''}${apiBasePath ?? '/api'}`;
    const facade = createProjectActivityFacade({
        chats: createRpcClient(ChatService, { apiBase, fetch }),
        git: createRpcClient(GitService, { apiBase, fetch }),
    });
    return {
        chats: (projectId: string, query: RepoGroupChatFeedQuery = {}, options: { signal?: AbortSignal } = {}): Promise<RepoGroupChatFeedResponse> =>
            call(() => facade.chats(projectId, query as Parameters<typeof facade.chats>[1], options) as unknown as Promise<RepoGroupChatFeedResponse>),
        pullAll: (projectId: string): Promise<{ results: ProjectPullResult[] }> =>
            call(() => facade.pullAll(projectId)),
    };
}
