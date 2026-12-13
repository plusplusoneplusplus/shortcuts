import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    SandboxCapacityState, SandboxChatSchema, SandboxPullRequestOutcome, SandboxPullRequestResultSchema, SandboxPullRequestSchema,
    SandboxSchema, SandboxService, SandboxState, type Sandbox,
} from '@plusplusoneplusplus/coc-api';
import type { SandboxManagerStatus, SandboxOverviewRow, SandboxPullRequestsResponse } from '@plusplusoneplusplus/coc-client';
import { loopbackJson } from './loopback';

export interface SandboxServiceDeps {
    /** This server's own REST base URL; every call goes through its sandbox routes. */
    getLocalBaseUrl: () => string;
}

const STATE: Record<string, SandboxState> = {
    preparing: SandboxState.PREPARING, ready: SandboxState.READY, failed: SandboxState.FAILED, parked: SandboxState.PARKED,
};
const CAPACITY: Record<SandboxManagerStatus['state'], SandboxCapacityState> = {
    'ok': SandboxCapacityState.OK, 'full': SandboxCapacityState.FULL, 'low-disk': SandboxCapacityState.LOW_DISK, 'hosting-off': SandboxCapacityState.OFF,
};
const OUTCOME: Record<string, SandboxPullRequestOutcome> = {
    'created': SandboxPullRequestOutcome.CREATED, 'existing': SandboxPullRequestOutcome.EXISTING, 'no-changes': SandboxPullRequestOutcome.NO_CHANGES,
    'uncommitted': SandboxPullRequestOutcome.UNCOMMITTED, 'failed': SandboxPullRequestOutcome.FAILED,
};

const time = (iso?: string) => {
    const ms = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(ms) ? timestampFromDate(new Date(ms)) : undefined;
};

export function toSandbox(row: SandboxOverviewRow): Sandbox {
    return create(SandboxSchema, {
        id: row.id, title: row.title, state: STATE[row.status] ?? SandboxState.UNSPECIFIED, branch: row.branch,
        repos: row.repos, availableRepos: row.availableRepos ?? [],
        local: row.usedBy.local, serverId: row.usedBy.server ?? '', serverLabel: row.usedBy.serverLabel ?? '',
        projectId: row.usedBy.projectId ?? '', projectName: row.usedBy.projectName ?? '',
        chats: row.chats.map(c => create(SandboxChatSchema, {
            chatId: c.processId, title: c.title ?? '', status: c.status, waitingOnYou: (c.pendingAskUserCount ?? 0) > 0,
            parentChatId: c.parentProcessId ?? '', activityAt: time(c.activityAt), promptPreview: c.promptPreview ?? '',
        })),
        pullRequests: (row.pullRequests ?? []).map(p => create(SandboxPullRequestSchema, { repo: p.name, url: p.url })),
        sizeBytes: BigInt(Math.max(0, Math.round(row.sizeBytes ?? 0))),
        createdAt: time(row.createdAt), activityAt: time(row.activityAt), parkedAt: time(row.parkedAt), error: row.error ?? '',
    });
}

const sandboxId = (id: string) => {
    if (!/^[A-Za-z0-9]+$/.test(id)) {throw new ConnectError('a sandbox id is required', Code.InvalidArgument);}
    return id;
};

export function createSandboxService(deps: SandboxServiceDeps): ServiceImpl<typeof SandboxService> {
    const call = <T>(pathname: string, method = 'GET', body?: unknown) => loopbackJson<T>(deps.getLocalBaseUrl(), pathname, method, body);
    const overview = async () => (await call<{ sandboxes: SandboxOverviewRow[] }>('/api/sandboxes/overview')).sandboxes;
    /** The overview row is what carries who uses a sandbox, so answers after a change re-read it. */
    const reread = async (id: string) => {
        const row = (await overview()).find(r => r.id === id);
        if (!row) {throw new ConnectError(`sandbox ${id} not found`, Code.NotFound);}
        return toSandbox(row);
    };

    return {
        async listSandboxes() {
            return { sandboxes: (await overview()).map(toSandbox) };
        },

        async getSandboxCapacity() {
            const s = await call<SandboxManagerStatus>('/api/sandboxes/status');
            return {
                state: CAPACITY[s.state] ?? SandboxCapacityState.UNSPECIFIED,
                max: s.capacity.max, active: s.capacity.active, preparing: s.capacity.preparing, parked: s.capacity.parked,
                maxPerRepo: s.perRepo.default, location: s.disk.location,
                freeBytes: BigInt(Math.max(0, Math.round(s.disk.freeBytes ?? 0))), minFreeBytes: BigInt(Math.round(s.disk.minFreeBytes)),
            };
        },

        async restoreSandbox(req) {
            const id = sandboxId(req.id);
            await call(`/api/sandboxes/${id}/restore`, 'POST');
            return { sandbox: await reread(id) };
        },

        async addSandboxRepo(req) {
            const id = sandboxId(req.id);
            if (!req.repo) {throw new ConnectError('a repo is required', Code.InvalidArgument);}
            await call(`/api/sandboxes/${id}/repos`, 'POST', { repo: req.repo });
            return { sandbox: await reread(id) };
        },

        async createSandboxPullRequests(req) {
            const id = sandboxId(req.id);
            const { results } = await call<SandboxPullRequestsResponse>(`/api/sandboxes/${id}/pr`, 'POST', {});
            return {
                results: results.map(r => create(SandboxPullRequestResultSchema, {
                    repo: r.name, outcome: OUTCOME[r.outcome] ?? SandboxPullRequestOutcome.UNSPECIFIED, url: r.url ?? '', error: r.error ?? '',
                })),
            };
        },

        async deleteSandbox(req) {
            const id = sandboxId(req.id);
            await call(`/api/sandboxes/${id}${req.force ? '?force=true' : ''}`, 'DELETE');
            return {};
        },
    };
}

export function registerSandboxService(router: ConnectRouter, deps: SandboxServiceDeps): void {
    router.service(SandboxService, createSandboxService(deps));
}
