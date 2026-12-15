/**
 * The old git REST routes (`/api/workspaces/:id/git/*`, `commit-chat-bindings`,
 * `worktrees`) as test-only routes that answer through an in-process
 * GitService, in the old wire's statuses and shapes (via the test-only
 * `createGitFacade` in git-rest-facade.ts).
 *
 * The REST git routes are gone; this keeps the git suites' scenarios running
 * end to end over the RPC.
 */

import { createClient, createRouterTransport, Code, ConnectError } from '@connectrpc/connect';
import { CompareBase, GitService } from '@plusplusoneplusplus/coc-api';
import { GitRunError, createGitFacade, type GitRangeBase } from './git-rest-facade';
import { sendJSON } from '../../../src/server/core/api-handler';
import { parseBodyOrReject } from '../../../src/server/shared/handler-utils';
import { registerGitService, type GitServiceDeps } from '../../../src/server/rpc/git-service';
import { createCommitChatOps } from '../../../src/server/git/commit-chat-ops';
import { gitReadOps } from '../../../src/server/git/git-read-ops';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import type { Route } from '../../../src/server/types';

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.PermissionDenied]: 403,
    [Code.NotFound]: 404,
    [Code.Aborted]: 409,
    [Code.AlreadyExists]: 409,
    [Code.FailedPrecondition]: 409,
    [Code.Unavailable]: 503,
};

type Rpc = ReturnType<typeof createClient<typeof GitService>>;
interface Ctx { git: ReturnType<typeof createGitFacade>; rpc: Rpc; store: GitServiceDeps['store'] }
type Answer = [number, unknown?];
interface Wire { method: string; pattern: RegExp; run: (c: Ctx, m: RegExpMatchArray, body: any, q: URLSearchParams) => Promise<Answer> }

const id = (m: RegExpMatchArray, i = 1) => decodeURIComponent(m[i]);
const ok = (v: unknown): Answer => [200, v];
const int = (q: URLSearchParams, name: string) => q.has(name) ? Number.parseInt(q.get(name)!, 10) : undefined;
const flag = (q: URLSearchParams, name: string) => q.get(name) === 'true';
const base = (q: URLSearchParams): GitRangeBase => q.get('base') === 'upstream' ? 'upstream' : 'default-branch';
const WS = '/api/workspaces/([^/]+)';
const re = (tail: string) => new RegExp(`^${WS}${tail}$`);
const HASH = '([a-f0-9]{4,40})';

const WIRE: Wire[] = [
    // ---- commits ----
    {
        method: 'GET', pattern: re('/git/commits'),
        run: async ({ git }, m, _b, q) => ok(await git.listCommits(id(m), {
            limit: Math.min(Math.max(int(q, 'limit') ?? 50, 1), 200), skip: Math.max(int(q, 'skip') ?? 0, 0),
            refresh: flag(q, 'refresh'), search: (q.get('search') ?? '').trim(),
        })),
    },
    {
        method: 'GET', pattern: re('/git/file-history'),
        run: async ({ git }, m, _b, q) => ok(await git.listFileHistory(id(m), q.get('path') ?? '', {
            limit: Math.min(Math.max(int(q, 'limit') ?? 50, 1), 200), skip: Math.min(Math.max(int(q, 'skip') ?? 0, 0), 10_000),
        })),
    },
    { method: 'GET', pattern: re('/git/file-blame'), run: async ({ git }, m, _b, q) => ok(await git.getFileBlame(id(m), q.get('path') ?? '')) },
    { method: 'GET', pattern: re(`/git/commits/${HASH}`), run: async ({ git }, m) => ok(await git.getCommit(id(m), m[2])) },
    { method: 'GET', pattern: re(`/git/commits/${HASH}/files`), run: async ({ git }, m) => ok(await git.listCommitFiles(id(m), m[2])) },
    { method: 'GET', pattern: re(`/git/commits/${HASH}/diff`), run: async ({ git }, m) => ok(await git.getCommitDiff(id(m), m[2])) },
    {
        method: 'GET', pattern: re(`/git/commits/${HASH}/files/(.+)/diff`),
        run: async ({ git }, m, _b, q) => ok(await git.getCommitFileDiff(id(m), m[2], id(m, 3), { full: flag(q, 'full'), oldPath: q.get('oldPath') ?? undefined })),
    },
    { method: 'GET', pattern: re('/git/commits/([^/]+)/files/(.+)/diff-content'), run: async ({ git }, m) => ok(await git.getCommitFileDiffContent(id(m), id(m, 2), id(m, 3))) },
    // ---- branch range ----
    { method: 'GET', pattern: re('/git/branch-range'), run: async ({ git }, m, _b, q) => ok(await git.getBranchRange(id(m), { refresh: flag(q, 'refresh'), base: base(q) })) },
    { method: 'GET', pattern: re('/git/branch-range/files'), run: async ({ git }, m, _b, q) => ok(await git.listBranchRangeFiles(id(m), { base: base(q) })) },
    {
        method: 'GET', pattern: re('/git/branch-range/diff'),
        run: async ({ rpc }, m, _b, q) => {
            const r = await rpc.diff({ repoId: id(m), source: { case: 'compare', value: base(q) === 'upstream' ? CompareBase.UPSTREAM : CompareBase.DEFAULT_BRANCH } });
            return ok({ diff: r.diff, ...(r.truncated ? { truncated: true, totalLines: r.totalLines } : {}) });
        },
    },
    { method: 'GET', pattern: re('/git/branch-range/files/(.+)/diff-content'), run: async ({ git }, m, _b, q) => ok(await git.getBranchRangeFileDiffContent(id(m), id(m, 2), { base: base(q) })) },
    { method: 'GET', pattern: re('/git/branch-range/files/(.+)/diff'), run: async ({ git }, m, _b, q) => ok(await git.getBranchRangeFileDiff(id(m), id(m, 2), { full: flag(q, 'full'), base: base(q) })) },
    // ---- branches, ops, state ----
    {
        method: 'GET', pattern: re('/git/branches'),
        run: async ({ git }, m, _b, q) => ok(await git.listBranches(id(m), {
            type: (q.get('type') ?? 'all') as 'local' | 'remote' | 'all', limit: Math.min(int(q, 'limit') ?? 100, 500), offset: int(q, 'offset') ?? 0, search: q.get('search') ?? undefined,
        })),
    },
    {
        // GetStatus folds this read into a larger answer; the old branch-status
        // scenarios drive the shared read (git-read-ops branchStatus) directly.
        method: 'GET', pattern: re('/git/branch-status'),
        run: async ({ store }, m) => {
            const ws = (await store.getWorkspaces()).find(w => w.id === id(m));
            return ws ? ok(await gitReadOps().branchStatus(ws)) : [404, { error: 'Workspace not found' }];
        },
    },
    { method: 'GET', pattern: re('/git/ops/latest'), run: async ({ git }, m, _b, q) => ok(await git.getLatestOperation(id(m), { op: q.get('op') ?? undefined })) },
    { method: 'GET', pattern: re('/git/ops/([^/]+)'), run: async ({ git }, m) => ok(await git.getOperation(id(m), id(m, 2))) },
    { method: 'GET', pattern: re('/git/repo-state'), run: async ({ git }, m) => ok(await git.getRepoState(id(m))) },
    { method: 'GET', pattern: re('/git/auto-pull'), run: async ({ git }, m) => ok(await git.getAutoPullStatus(id(m))) },
    // ---- working tree ----
    { method: 'GET', pattern: re('/git/changes'), run: async ({ git }, m, _b, q) => ok(await git.getWorkingTreeChanges(id(m), { refresh: flag(q, 'refresh') })) },
    {
        method: 'GET', pattern: re('/git/changes/files/(.+)/diff'),
        run: async ({ git }, m, _b, q) => ok(await git.getWorkingTreeFileDiff(id(m), id(m, 2), { stage: q.get('stage') ?? undefined, full: flag(q, 'full') })),
    },
    { method: 'GET', pattern: re('/git/changes/files/(.+)/content'), run: async ({ git }, m, _b, q) => ok(await git.getWorkingTreeFileContent(id(m), id(m, 2), (q.get('stage') ?? 'unstaged') as never)) },
    // ---- writes ----
    { method: 'POST', pattern: re('/git/commit-message/generate'), run: async ({ git }, m, b) => ok(await git.generateCommitMessage(id(m), { model: typeof b.model === 'string' ? b.model : undefined })) },
    {
        method: 'POST', pattern: re('/git/patch/export'),
        run: async ({ git }, m, b) => ok(await git.exportCommitPatches(id(m), Array.isArray(b.hashes) ? b.hashes : (b.hash ? [b.hash] : []))),
    },
    { method: 'POST', pattern: re('/git/patch/apply'), run: async ({ git }, m, b) => ok(await git.applyCommitPatch(id(m), b)) },
    { method: 'POST', pattern: re('/git/rebase-reorder'), run: async ({ git }, m, b) => [202, await git.rebaseReorder(id(m), Array.isArray(b.commits) ? b.commits : [])] },
    // ---- commit chat bindings ----
    { method: 'POST', pattern: re(`/commit-chat-bindings/${HASH}/fresh`), run: async ({ git }, m) => ok(await git.startFreshCommitChat(id(m), m[2])) },
    { method: 'POST', pattern: re('/commit-chat-bindings/rebind'), run: async ({ git }, m, b) => ok(await git.rebindCommitChatBinding(id(m), b.oldHash ?? '', b.newHash ?? '')) },
    { method: 'GET', pattern: re(`/commit-chat-bindings/${HASH}`), run: async ({ git }, m) => ok(await git.getCommitChatBinding(id(m), m[2])) },
    { method: 'POST', pattern: re('/commit-chat-bindings'), run: async ({ git }, m, b) => [201, await git.createCommitChatBinding(id(m), b.commitHash ?? '', b.taskId ?? '')] },
    { method: 'DELETE', pattern: re(`/commit-chat-bindings/${HASH}`), run: async ({ git }, m) => { await git.deleteCommitChatBinding(id(m), m[2]); return [204]; } },
    // ---- worktrees ----
    { method: 'GET', pattern: re('/worktrees'), run: async ({ git }, m) => ok(await git.listWorktrees(id(m))) },
    { method: 'POST', pattern: re('/worktrees/([^/]+)/cleanup'), run: async ({ git }, m) => ok(await git.cleanupWorktree(id(m), id(m, 2))) },
];

async function answer(ctx: Ctx, wire: Wire, m: RegExpMatchArray, body: any, q: URLSearchParams): Promise<Answer> {
    try {
        return await wire.run(ctx, m, body ?? {}, q);
    } catch (err) {
        if (err instanceof GitRunError) {return [err.status, err.body];}
        if (typeof (err as { statusCode?: unknown })?.statusCode === 'number') {
            return [(err as { statusCode: number }).statusCode, { error: (err as Error).message }];
        }
        const e = ConnectError.from(err);
        return [STATUS[e.code] ?? 500, { error: e.rawMessage }];
    }
}

/** An in-process GitService and its REST-shaped facade. */
export function gitRpcContext(deps: GitServiceDeps): Ctx {
    const transport = createRouterTransport(router => registerGitService(router, deps));
    const rpc = createClient(GitService, transport);
    return { rpc, git: createGitFacade(rpc), store: deps.store };
}

/**
 * Binding reads for suites that bind fake commit hashes: GitService shows a
 * binding only as `Commit.chat_id` on a commit it can read, so these two old
 * reads go to the shared commit-chat ops on the same database.
 */
function bindingReads(store: GitServiceDeps['store'], db: NativeDatabase): Wire[] {
    const ops = createCommitChatOps({ store, db });
    const known = async (wsId: string) => (await store.getWorkspaces()).some(w => w.id === wsId);
    return [
        {
            method: 'GET', pattern: re(`/commit-chat-bindings/${HASH}`),
            run: async (_c, m) => {
                if (!await known(id(m))) {return [404, { error: 'Workspace not found' }];}
                const taskId = ops.get(id(m), m[2]);
                return taskId ? ok({ commitHash: m[2], taskId }) : [404, { error: 'Binding not found' }];
            },
        },
        {
            method: 'GET', pattern: re('/commit-chat-bindings'),
            run: async (_c, m) => await known(id(m)) ? ok({ bindings: ops.list(id(m)) }) : [404, { error: 'Workspace not found' }],
        },
    ];
}

/**
 * Push the old git REST routes onto `routes`, answered by an in-process
 * GitService. With `db`, GitService keeps commit-chat bindings there, and the
 * binding reads come from it directly (see `bindingReads`).
 */
export function registerGitRestRoutes(routes: Route[], deps: GitServiceDeps & { db?: NativeDatabase }): void {
    const { db, ...rest } = deps;
    const store = db ? new Proxy(rest.store, { get: (t, k) => k === 'getDatabase' ? () => db : Reflect.get(t, k) }) : rest.store;
    const ctx = gitRpcContext({ ...rest, store });
    const wires = db ? [...bindingReads(store, db), ...WIRE.filter(w => !(w.method === 'GET' && w.pattern.source.includes('commit-chat-bindings')))] : WIRE;
    for (const wire of wires) {
        routes.push({
            method: wire.method, pattern: wire.pattern,
            handler: async (req, res, match) => {
                let body: any = {};
                if (wire.method === 'POST' || wire.method === 'PUT') {
                    body = await parseBodyOrReject(req, res);
                    if (body === null) {return;}
                }
                const [status, out] = await answer(ctx, wire, match!, body, new URL(req.url ?? '', 'http://localhost').searchParams);
                if (out === undefined) { res.writeHead(status); res.end(); return; }
                sendJSON(res, status, out);
            },
        });
    }
}
