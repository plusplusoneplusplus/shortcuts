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
    type Sandbox,
} from '../gen/coc/v1/sandbox_pb';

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

export function createMockSandboxService(sandboxes: Sandbox[]): ServiceImpl<typeof SandboxService> {
    const find = (id: string) => {
        const found = sandboxes.find(s => s.id === id);
        if (!found) {throw new ConnectError(`sandbox ${id} not found`, Code.NotFound);}
        return found;
    };
    const touch = (s: Sandbox) => { s.activityAt = timestampFromDate(new Date()); };
    return {
        listSandboxes: () => ({
            sandboxes: [...sandboxes]
                .sort((a, b) => Number((b.activityAt?.seconds ?? 0n) - (a.activityAt?.seconds ?? 0n)))
                .map(s => clone(SandboxSchema, s)),
        }),
        getSandboxCapacity: () => {
            const count = (state: SandboxState) => sandboxes.filter(s => s.state === state).length;
            const active = count(SandboxState.READY);
            const preparing = count(SandboxState.PREPARING);
            return {
                state: active + preparing >= MAX_SANDBOXES ? SandboxCapacityState.FULL : SandboxCapacityState.OK,
                max: MAX_SANDBOXES, active, preparing, parked: count(SandboxState.PARKED), maxPerRepo: 2,
                location: '~/.coc/sandboxes', freeBytes: BigInt(80_000_000_000), minFreeBytes: BigInt(5_000_000_000),
            };
        },
        restoreSandbox: (req) => {
            const s = find(req.id);
            if (s.state !== SandboxState.PARKED) {throw new ConnectError(`sandbox ${req.id} is not parked`, Code.FailedPrecondition);}
            s.state = SandboxState.READY;
            s.parkedAt = undefined;
            touch(s);
            return { sandbox: clone(SandboxSchema, s) };
        },
        addSandboxRepo: (req) => {
            const s = find(req.id);
            const at = s.availableRepos.indexOf(req.repo);
            if (at < 0) {throw new ConnectError(`repo ${req.repo} can't be added to ${req.id}`, Code.InvalidArgument);}
            s.availableRepos.splice(at, 1);
            s.repos.push(req.repo);
            touch(s);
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
            return {};
        },
    };
}
