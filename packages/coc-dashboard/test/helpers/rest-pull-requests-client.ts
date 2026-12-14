/**
 * The REST-era pull request reads, kept for tests only. The server serves
 * pull requests over PullRequestService now, but component tests still fake
 * them as fetches to `/api/origins/:o/pull-requests...`; the pull request shim
 * (test/shims/pull-requests.ts) falls back here for any method the client a
 * test hands in does not fake on `client.pullRequests`. The RPC wire itself is
 * tested in test/react/api/pullRequests.test.ts.
 */

import { encodePathSegment, HttpTransport, type CocClient, type CocRequestOptions, type RequestAdapter } from '@plusplusoneplusplus/coc-client';

type Scope = { workspaceId?: string; repoId?: string; signal?: AbortSignal };

const scopeQuery = (o?: Scope) => (o?.workspaceId || o?.repoId ? { workspaceId: o.workspaceId, repoId: o.repoId } : undefined);
const prs = (originId: string, suffix = '') => `/origins/${encodePathSegment(originId)}/pull-requests${suffix}`;
const bindings = (originId: string, suffix = '') => `/origins/${encodePathSegment(originId)}/pull-request-chat-bindings${suffix}`;

export function restPullRequestsFor(client: Pick<CocClient, 'options'>) {
    // The client's own transport keeps the SPA's error mapping; a bare options bag gets a plain one.
    const t: RequestAdapter = (client as unknown as { transport?: RequestAdapter }).transport ?? new HttpTransport(client.options);
    const req = <T>(path: string, options?: CocRequestOptions) => t.request<T>(path, options);
    return {
        listForOrigin: (originId: string, q: Scope & { status?: string; scope?: string; top?: number; skip?: number; force?: boolean; author?: string; search?: string }, init?: { signal?: AbortSignal }) =>
            req<{ pullRequests: unknown[]; total?: number; fetchedAt?: number }>(prs(originId), {
                query: {
                    workspaceId: q.workspaceId, repoId: q.repoId, status: q.status, scope: q.scope, top: q.top, skip: q.skip,
                    force: q.force === true ? 'true' : undefined, author: q.author, search: q.search,
                },
                signal: init?.signal ?? q.signal,
            }),
        getForOrigin: (originId: string, prId: string, o: Scope & { force?: boolean }) =>
            req<unknown>(prs(originId, `/${encodePathSegment(prId)}`), {
                query: { workspaceId: o.workspaceId, repoId: o.repoId, force: o.force === true ? 'true' : undefined }, signal: o.signal,
            }),
        getDiffForOrigin: (originId: string, prId: string, o: Scope) => {
            const path = prs(originId, `/${encodePathSegment(prId)}/diff`);
            const options = { query: scopeQuery(o), signal: o.signal };
            return t.requestText ? t.requestText(path, options) : req<string>(path, options);
        },
        getFileDiffForOrigin: (originId: string, prId: string, filePath: string, o: Scope & { fullContext?: boolean }) =>
            req<{ diff: string; fullContextUnavailable?: boolean }>(prs(originId, `/${encodePathSegment(prId)}/diff/files/${encodePathSegment(filePath)}`), {
                query: { ...scopeQuery(o), fullContext: o.fullContext === true ? 'true' : undefined }, signal: o.signal,
            }),
        getFileDiffContentForOrigin: (originId: string, prId: string, filePath: string, o: Scope) =>
            req<unknown>(prs(originId, `/${encodePathSegment(prId)}/files/${encodePathSegment(filePath)}/content`), { query: scopeQuery(o), signal: o.signal }),
        listRecentOpenedForOrigin: (originId: string, o?: Scope) =>
            req<{ entries: unknown[] }>(prs(originId, '/recent-opened'), { query: scopeQuery(o), signal: o?.signal }),
        recordRecentOpenedForOrigin: (originId: string, entry: Record<string, unknown>, o?: Scope) =>
            req<{ entries: unknown[] }>(prs(originId, '/recent-opened'), {
                method: 'POST', body: { ...(o?.workspaceId ? { workspaceId: o.workspaceId } : {}), ...(o?.repoId ? { repoId: o.repoId } : {}), ...entry },
            }),
        removeRecentOpenedForOrigin: (originId: string, prNumber: number, o?: Scope) =>
            req<{ entries: unknown[] }>(prs(originId, `/recent-opened/${prNumber}`), { method: 'DELETE', query: scopeQuery(o) }),
        listChatBindingsForOrigin: (originId: string, o?: { taskId?: string }) =>
            req<{ bindings: Record<string, unknown> }>(bindings(originId), o?.taskId ? { query: { taskId: o.taskId } } : undefined),
        getChatBindingForOrigin: (originId: string, prId: string) => req<unknown>(bindings(originId, `/${encodePathSegment(prId)}`)),
        createChatBindingForOrigin: (originId: string, prId: string, taskId: string) =>
            req<unknown>(bindings(originId), { method: 'POST', body: { prId, taskId } }),
        deleteChatBindingForOrigin: (originId: string, prId: string) =>
            req<void>(bindings(originId, `/${encodePathSegment(prId)}`), { method: 'DELETE' }),
        startFreshChatForOrigin: (originId: string, prId: string, workspaceId: string) =>
            req<unknown>(bindings(originId, `/${encodePathSegment(prId)}/fresh`), { method: 'POST', body: {}, query: { workspaceId } }),
        getReviewProgressForOrigin: (originId: string, prId: string, headSha: string, o?: Scope) =>
            req<unknown>(prs(originId, `/${encodePathSegment(prId)}/review-progress`), { query: { ...scopeQuery(o), headSha }, signal: o?.signal }),
        saveReviewProgressForOrigin: (originId: string, prId: string, body: Record<string, unknown>, o?: Scope) =>
            req<unknown>(prs(originId, `/${encodePathSegment(prId)}/review-progress`), {
                method: 'PUT', body: { ...(o?.workspaceId ? { workspaceId: o.workspaceId } : {}), ...(o?.repoId ? { repoId: o.repoId } : {}), ...body },
            }),
    };
}
