import { clone, create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    SandboxCapacityState,
    SandboxChatSchema,
    SandboxPullRequestOutcome,
    SandboxPullRequestResultSchema,
    SandboxPullRequestSchema,
    SandboxSchema,
    SandboxService,
    SandboxState,
    SandboxApplyOutcome,
    SandboxApplyResultSchema,
    SandboxCloseCheckSchema,
    SandboxRepoCloseStateSchema,
    SandboxRepoSchema,
    SandboxThreadSchema,
    SandboxThreadState,
    ThreadLocalFileSchema,
    ThreadMoveSchema,
    ThreadMoveState,
    type Sandbox,
    type SandboxThread,
    type ThreadMove,
} from '../gen/coc/v1/sandbox_pb';
import { sandboxRunLocation } from '../run-location';
import { MOCK_MACHINE } from './fixtures';
import { typescriptMockCore, type MockApiCore } from './mock-core';

const MAX_SANDBOXES = 4;

export function defaultMockSandboxes(): Sandbox[] {
    const at = (minutesAgo: number) => timestampFromDate(new Date(Date.now() - minutesAgo * 60_000));
    return [
        create(SandboxSchema, {
            id: 'sbx-1', title: 'Fix Safari export button', state: SandboxState.READY, branch: 'claude/fix-safari-export',
            repos: ['shortcuts'], availableRepos: ['coc-ios'], local: true, projectId: 'project-coc', projectName: 'CoC',
            chats: [create(SandboxChatSchema, { chatId: 'chat-thread-1', title: 'Fix Safari export button', status: 'running', activityAt: at(2) })],
            sizeBytes: BigInt(420_000_000), createdAt: at(90), activityAt: at(2),
        }),
        create(SandboxSchema, {
            id: 'sbx-2', title: 'Add iOS inbox', state: SandboxState.PARKED, branch: 'claude/ios-inbox',
            repos: ['coc-ios'], availableRepos: ['shortcuts'], local: false, serverId: 'server-mac', serverLabel: 'Mac',
            projectId: 'project-ios', projectName: 'CoC iOS',
            pullRequests: [create(SandboxPullRequestSchema, { repo: 'coc-ios', url: 'https://github.com/example/coc-ios/pull/21' })],
            createdAt: at(600), activityAt: at(300), parkedAt: at(240),
        }),
    ];
}

let nextId = 1;
const invalid = (message: string): never => { throw new ConnectError(message, Code.InvalidArgument); };
const repoName = (url: string) => url.replace(/\.git$/, '').split(/[/:]/).filter(Boolean).pop() ?? 'repo';

export function createMockSandboxService(
    sandboxes: Sandbox[],
    threads: SandboxThread[] = [],
    admit: MockApiCore['sandboxAdmission'] = typescriptMockCore.sandboxAdmission,
): ServiceImpl<typeof SandboxService> {
    const moves: { projectId: string; move: ThreadMove }[] = [];
    const findThread = (projectId: string, id: string) => {
        const found = threads.find(t => t.projectId === projectId && t.id === id);
        if (!found) {throw new ConnectError(`thread ${id} not found`, Code.NotFound);}
        return found;
    };
    const find = (id: string) => {
        if (!/^[A-Za-z0-9-]+$/.test(id)) {throw new ConnectError('a sandbox id is required', Code.InvalidArgument);}
        const found = sandboxes.find(s => s.id === id);
        if (!found) {throw new ConnectError(`sandbox ${id} not found`, Code.NotFound);}
        return found;
    };
    const touch = (s: Sandbox) => { s.activityAt = timestampFromDate(new Date()); };
    return {
        listSandboxes: (req) => ({
            sandboxes: [...sandboxes]
                .filter(s => !req.origin || s.origin?.server === req.origin || `${s.origin?.server}:${s.origin?.project}` === req.origin)
                .sort((a, b) => Number((b.activityAt?.seconds ?? 0n) - (a.activityAt?.seconds ?? 0n)))
                .map(s => {
                    const listed = clone(SandboxSchema, s);
                    if (listed.origin) {listed.origin.instructions = '';}
                    return listed;
                }),
        }),
        getSandboxCapacity: () => {
            const count = (state: SandboxState) => sandboxes.filter(s => s.state === state).length;
            const active = count(SandboxState.READY);
            const preparing = count(SandboxState.PREPARING);
            // Full when one more sandbox would be refused, by the server's admission rule.
            const holding = sandboxes.filter(s => s.state === SandboxState.READY || s.state === SandboxState.PREPARING).map(() => []);
            return {
                state: admit(holding, MAX_SANDBOXES, [], []).kind === 'server-full' ? SandboxCapacityState.FULL : SandboxCapacityState.OK,
                max: MAX_SANDBOXES, active, preparing, parked: count(SandboxState.PARKED), maxPerRepo: 2,
                location: '~/.coc/sandboxes', freeBytes: BigInt(80_000_000_000), minFreeBytes: BigInt(5_000_000_000),
                enabled: true, repoUsage: [], cacheBytes: BigInt(0), cachedRepos: [], signIns: [],
            };
        },
        updateSandbox: (req) => {
            const s = find(req.sandbox?.id ?? '');
            const paths = req.updateMask?.paths ?? [];
            if (paths.length !== 1 || !['state', 'repos'].includes(paths[0])) {throw new ConnectError('update_mask must name state or repos', Code.InvalidArgument);}
            if (paths[0] === 'repos') {
                const wanted = req.sandbox!.repos;
                if (s.repos.some(r => !wanted.includes(r))) {throw new ConnectError(`repos can't be taken out of ${s.id}`, Code.InvalidArgument);}
                for (const repo of wanted.filter(r => !s.repos.includes(r))) {
                    const at = s.availableRepos.indexOf(repo);
                    if (at < 0) {throw new ConnectError(`repo ${repo} can't be added to ${s.id}`, Code.InvalidArgument);}
                    s.availableRepos.splice(at, 1);
                    s.repos.push(repo);
                }
                touch(s);
                return { sandbox: clone(SandboxSchema, s) };
            }
            if (req.sandbox!.state === SandboxState.READY) {
                if (s.state !== SandboxState.PARKED) {throw new ConnectError(`sandbox ${s.id} is not parked`, Code.FailedPrecondition);}
                s.state = SandboxState.READY;
                s.parkedAt = undefined;
                touch(s);
                return { sandbox: clone(SandboxSchema, s) };
            }
            if (req.sandbox!.state !== SandboxState.PARKED) {throw new ConnectError('state can be set to PARKED or READY', Code.InvalidArgument);}
            if (s.state !== SandboxState.READY) {throw new ConnectError(`sandbox ${s.id} is not ready`, Code.FailedPrecondition);}
            if (!req.stopChats && s.chats.some(c => c.status === 'running')) {
                throw new ConnectError(`sandbox ${s.id} has running chats; pass stop_chats`, Code.FailedPrecondition);
            }
            s.state = SandboxState.PARKED;
            s.parkedAt = timestampFromDate(new Date());
            return { sandbox: clone(SandboxSchema, s) };
        },
        createSandboxPullRequests: (req) => {
            const s = find(req.id);
            const results = s.repos.map(repo => {
                const existing = s.pullRequests.find(p => p.repo === repo);
                if (existing) {
                    return create(SandboxPullRequestResultSchema, { repo, outcome: SandboxPullRequestOutcome.EXISTING, url: existing.url });
                }
                const url = `https://github.com/example/${repo}/pull/${100 + s.pullRequests.length}`;
                s.pullRequests.push(create(SandboxPullRequestSchema, { repo, url }));
                return create(SandboxPullRequestResultSchema, { repo, outcome: SandboxPullRequestOutcome.CREATED, url });
            });
            return { results };
        },
        deleteSandbox: (req) => {
            const s = find(req.id);
            if (!req.force && s.chats.some(c => c.status === 'running')) {
                throw new ConnectError(`sandbox ${req.id} has running chats; pass force`, Code.FailedPrecondition);
            }
            sandboxes.splice(sandboxes.indexOf(s), 1);
            return { sandbox: clone(SandboxSchema, s) };
        },
        createSandbox: (req) => {
            if (req.requestId) {
                const same = sandboxes.find(s => s.requestId === req.requestId);
                if (same) {return { sandbox: clone(SandboxSchema, same) };}
            }
            if (req.repos.length === 0) {throw new ConnectError('at least one repo is required', Code.InvalidArgument);}
            const now = timestampFromDate(new Date());
            const id = `sbxnew${nextId++}`;
            const s = create(SandboxSchema, {
                id, title: req.title || 'Sandbox', state: SandboxState.READY, branch: `coc/${id}`,
                repos: req.repos.map(r => r.name || repoName(r.url)), availableRepos: req.available.map(r => r.name || repoName(r.url)),
                local: !req.origin, serverId: req.origin?.server ?? '', projectId: req.origin?.project ?? '',
                workspaceId: `sandbox-${id}`, rootPath: `~/.coc/sandboxes/${id}`,
                repoDetails: req.repos.map(r => create(SandboxRepoSchema, {
                    url: r.url, name: r.name || repoName(r.url), path: `~/.coc/sandboxes/${id}/${r.name || repoName(r.url)}`,
                    readOnly: r.readOnly, baseRef: r.baseRef,
                })),
                availableRepoDetails: req.available, origin: req.origin, requestId: req.requestId,
                environmentId: req.environmentId, createdAt: now, updatedAt: now, activityAt: now,
            });
            sandboxes.push(s);
            return { sandbox: clone(SandboxSchema, s) };
        },
        getSandbox: (req) => {
            const s = find(req.id);
            return {
                sandbox: clone(SandboxSchema, s),
                closeCheck: req.closeCheck ? create(SandboxCloseCheckSchema, {
                    running: s.chats.filter(c => c.status === 'running' || c.status === 'queued'),
                    waiting: s.chats.filter(c => c.pendingQuestions > 0 || c.waitingOnYou),
                    repos: s.repos.map(name => create(SandboxRepoCloseStateSchema, { name })),
                }) : undefined,
            };
        },
        listSandboxThreads: (req) => ({
            threads: !req.projectId ? invalid('a project id is required') : threads.filter(t => t.projectId === req.projectId).map(t => clone(SandboxThreadSchema, t)),
        }),
        createSandboxThread: (req) => {
            if (!req.projectId) {throw new ConnectError('a project id is required', Code.InvalidArgument);}
            if (!req.content.trim()) {throw new ConnectError('content is required', Code.InvalidArgument);}
            const now = timestampFromDate(new Date());
            const id = `thread${nextId++}`;
            const t = create(SandboxThreadSchema, {
                id, projectId: req.projectId, serverId: 'local', serverLabel: 'This computer', sandboxId: `sbx${id}`,
                workspaceId: `sandbox-sbx${id}`, title: req.title || req.content.slice(0, 60), state: SandboxThreadState.STARTED,
                chatId: `chat-${id}`, createdAt: now, updatedAt: now, online: true, sandboxState: SandboxState.READY, chatStatus: 'running',
                runLocation: sandboxRunLocation({ machine: MOCK_MACHINE, sandboxId: `sbx${id}`, sandboxStatus: 'ready' }),
            });
            threads.push(t);
            return { thread: clone(SandboxThreadSchema, t) };
        },
        restartSandboxThread: (req) => {
            const at = threads.findIndex(x => x.projectId === req.projectId && x.id === req.id);
            if (at < 0) {throw new ConnectError(`thread ${req.id} not found`, Code.NotFound);}
            const [old] = threads.splice(at, 1);
            const id = `thread${nextId++}`;
            const t = clone(SandboxThreadSchema, { ...old, id, chatLost: false, chatStatus: 'running', chatId: `chat-${id}` });
            threads.push(t);
            return { thread: clone(SandboxThreadSchema, t) };
        },
        applySandboxThread: (req) => {
            const t = findThread(req.projectId, req.id);
            if (t.serverId !== 'local') {throw new ConnectError('only sandboxes on this computer can be applied', Code.InvalidArgument);}
            return { results: [create(SandboxApplyResultSchema, { repo: 'repo', outcome: SandboxApplyOutcome.NO_CHANGES })] };
        },
        deleteSandboxThread: (req) => {
            const at = threads.findIndex(x => x.projectId === req.projectId && x.id === req.id);
            if (at < 0) {throw new ConnectError(`thread ${req.id} not found`, Code.NotFound);}
            threads.splice(at, 1);
            return {};
        },
        listThreadLocalFiles: (req) => {
            findThread(req.projectId, req.threadId);
            return { files: [
                create(ThreadLocalFileSchema, { path: 'app/.env', sizeBytes: BigInt(180) }),
                create(ThreadLocalFileSchema, { path: 'app/data.db', sizeBytes: BigInt(80_000_000), tooBig: true }),
            ] };
        },
        createThreadMove: (req) => {
            const t = findThread(req.projectId, req.threadId);
            const move = create(ThreadMoveSchema, { id: `move${nextId++}`, sandboxId: t.sandboxId, serverId: req.serverId, state: ThreadMoveState.PREPARING });
            moves.push({ projectId: req.projectId, move });
            return { move: clone(ThreadMoveSchema, move) };
        },
        listThreadMoves: (req) => ({ moves: moves.filter(m => m.projectId === req.projectId).map(m => clone(ThreadMoveSchema, m.move)), enabled: true }),
        deleteThreadMove: (req) => {
            const at = moves.findIndex(m => m.projectId === req.projectId && m.move.id === req.id);
            if (at >= 0) {moves.splice(at, 1);}
            return {};
        },
    };
}
