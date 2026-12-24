/**
 * SandboxService over Connect, answered from the sandbox host and the
 * project-thread links: requests reach the host as the JSON shapes it works
 * in, answers come back as messages, and the server's sandbox-message readers turn them
 * back into the same JSON (src/server/sandboxes/sandbox-messages.ts).
 */
import { timestampDate } from '@bufbuild/protobuf/wkt';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import {
    SandboxApplyMode, SandboxApplyOutcome, SandboxCapacityState, SandboxPullRequestOutcome, SandboxService, SandboxState, SandboxThreadState,
    createCocClient, createCocTransport,
} from '@plusplusoneplusplus/coc-api';
import type { RemoteProjectChat, SandboxInfo, SandboxManagerStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerSandboxService, type SandboxServiceDeps } from '../../src/server/rpc/sandbox-service';
import { SandboxError } from '../../src/server/sandboxes/sandbox-service';
import { capacityJson, closeCheckJson, createSandboxRequestMessage, sandboxJson, sandboxThreadJson } from '../../src/server/sandboxes/sandbox-messages';

const info: SandboxInfo = {
    id: 'abc123', title: 'Fix export', status: 'ready', workspaceId: 'sandbox-abc123', rootPath: '/s/abc123', branch: 'coc/fix-1',
    repos: [{
        url: 'https://example.test/acme/app.git', name: 'app', path: '/s/abc123/app', readOnly: false, baseSha: 'deadbeef',
        setup: { command: 'npm ci', ok: false, output: 'boom' },
        pullRequest: { url: 'https://example.test/acme/app/pull/7', id: 7, state: 'merged', stateAt: '2026-12-13T06:00:00.000Z' },
    }],
    available: [{ url: 'https://example.test/acme/docs.git', name: 'docs', readOnly: true }],
    origin: { server: 'mac-id', project: 'p1', instructions: 'be brief' },
    createdAt: '2026-12-13T05:00:00.000Z', updatedAt: '2026-12-13T06:00:00.000Z', requestId: 'r1', sizeBytes: 1234,
    chats: [{ processId: 'c1', title: 'Fix', status: 'completed', endTime: '2026-12-13T06:00:00.000Z', pendingAskUserCount: 2 }],
    firstChat: { state: 'started', processId: 'c1' },
};

const status: SandboxManagerStatus = {
    version: 1, state: 'low-disk', enabled: true, capacity: { max: 5, active: 2, preparing: 1, parked: 3 },
    perRepo: { default: 2, usage: [{ repo: 'example.test/acme/app', active: 1, limit: 2 }] },
    disk: { location: '/s', freeBytes: 10, minFreeBytes: 20, cacheBytes: 30 },
    cachedRepos: [{ repo: 'example.test/acme/app', lastFetchAt: '2026-12-13T05:00:00.000Z' }],
    auth: [{ host: 'example.test', ok: true, how: 'account' }],
};

const thread: RemoteProjectChat = {
    id: 'rc1', projectId: 'p1', serverId: 'local', sandboxId: 'abc123', workspaceId: 'sandbox-abc123', title: 'Fix export', state: 'started',
    processId: 'c1', createdAt: '2026-12-13T05:00:00.000Z', updatedAt: '2026-12-13T06:00:00.000Z', online: true, branch: 'coc/fix-1',
    pullRequests: [{ name: 'app', url: 'https://example.test/acme/app/pull/7', state: 'open' }], setupFailures: [{ name: 'app', output: 'boom' }],
    sandboxStatus: 'ready', chatStatus: 'completed', pendingAskUserCount: 1, report: { state: 'watching' },
    lastReplyPreview: 'Done: PR #42 merged.',
    sandboxChats: [{ processId: 'c2', status: 'running', parentProcessId: 'c1', lastReplyPreview: 'Checking the tests.', liveStatus: 'Running tests' }],
};

describe('Connect RPC: SandboxService', () => {
    let server: http.Server;
    let deps: SandboxServiceDeps;
    let host: Record<string, ReturnType<typeof vi.fn> | boolean>;
    let threads: Record<string, ReturnType<typeof vi.fn>>;
    const client = () => createCocClient(SandboxService, createCocTransport({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));

    beforeEach(async () => {
        host = {
            enabled: true,
            status: vi.fn(async () => status),
            overview: vi.fn(async () => [{
                id: 'abc123', title: 'Fix export', status: 'ready', branch: 'coc/fix-1', repos: ['app'], usedBy: { local: false, server: 'mac-id', serverLabel: 'Mac', projectId: 'p1' },
                chats: [], createdAt: info.createdAt, activityAt: info.updatedAt,
            }]),
            list: vi.fn(async () => [info]),
            get: vi.fn(async (id: string) => (id === info.id ? info : undefined)),
            create: vi.fn(async () => ({ ...info, status: 'preparing' })),
            restore: vi.fn(async () => info),
            addRepo: vi.fn(async () => ({ sandbox: info, repo: info.repos[0], added: true })),
            createPullRequests: vi.fn(async () => ({ sandbox: info, results: [{ name: 'app', outcome: 'created', url: 'u' }, { name: 'docs', outcome: 'uncommitted', error: 'dirty' }] })),
            park: vi.fn(async () => ({ ...info, status: 'parked', parkedAt: '2026-12-13T07:00:00.000Z' })),
            closeCheck: vi.fn(async () => ({ running: [{ processId: 'c2', status: 'running' }], waiting: [{ processId: 'c1', questions: 2 }], repos: [{ name: 'app', uncommitted: true, unpushedCommits: 3 }] })),
            remove: vi.fn(async (id: string, options: { force?: boolean }) => {
                if (!options.force) {throw new SandboxError(409, 'chats still run');}
                return { ...info, status: 'removed' };
            }),
        };
        threads = {
            list: vi.fn(async () => [thread]),
            start: vi.fn(async () => ({ ...thread, state: 'preparing' })),
            apply: vi.fn(async () => [{ name: 'app', outcome: 'applied', folder: 'app', commit: 'abc' }]),
            remove: vi.fn(async (_p: string, id: string) => id === 'rc1'),
        };
        deps = { host: host as never, threads: threads as never };
        const handle = createRpcHandler(router => registerSandboxService(router, deps));
        server = http.createServer((req, res) => { if (!handle(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('lists the overview, or an origin\'s full sandboxes that round-trip to the same JSON', async () => {
        const [row] = (await client().listSandboxes({})).sandboxes;
        expect(row).toMatchObject({ id: 'abc123', state: SandboxState.READY, serverLabel: 'Mac', projectId: 'p1', local: false });
        const [full] = (await client().listSandboxes({ origin: 'mac-id:p1' })).sandboxes;
        expect(host.list).toHaveBeenCalledWith('mac-id:p1');
        expect(sandboxJson(full)).toEqual({ ...info, origin: { server: 'mac-id', project: 'p1' } });
    });

    it('refuses origin reads while hosting is off', async () => {
        host.enabled = false;
        await expect(client().listSandboxes({ origin: 'mac-id' })).rejects.toMatchObject({ code: Code.PermissionDenied });
        await expect(client().getSandbox({ id: 'abc123' })).rejects.toMatchObject({ code: Code.PermissionDenied });
    });

    it('still reads this server\'s own sandbox while hosting is off', async () => {
        host.enabled = false;
        host.get.mockResolvedValueOnce({ ...info, local: true });
        const { closeCheck } = await client().getSandbox({ id: 'abc123', closeCheck: true });
        expect(closeCheck?.repos).not.toHaveLength(0);
    });

    it('maps capacity with usage, cache and sign-ins', async () => {
        const capacity = await client().getSandboxCapacity({});
        expect(capacity).toMatchObject({ state: SandboxCapacityState.LOW_DISK, max: 5, active: 2, maxPerRepo: 2, freeBytes: 10n, minFreeBytes: 20n });
        expect(capacityJson(capacity)).toEqual(status);
    });

    it('creates a sandbox from the request the origin sent', async () => {
        const body = {
            repos: [{ url: 'https://example.test/acme/app.git', setupCommand: 'npm ci' }], available: [{ url: 'https://example.test/acme/docs.git', readOnly: true }],
            title: 'Fix export', origin: { server: 'mac-id', project: 'p1' }, requestId: 'r1', environmentId: 'env1',
            firstChat: { content: 'go', mode: 'autopilot' as const, attachments: [{ type: 'image', dataUrl: 'data:,' }] },
        };
        const { sandbox } = await client().createSandbox(createSandboxRequestMessage(body));
        expect(host.create).toHaveBeenCalledWith(body);
        expect(sandbox?.state).toBe(SandboxState.PREPARING);
    });

    it('gets a sandbox with its close check, and 404s a missing one', async () => {
        const { sandbox, closeCheck } = await client().getSandbox({ id: 'abc123', closeCheck: true });
        expect(sandbox?.workspaceId).toBe('sandbox-abc123');
        expect(sandboxJson(sandbox!)).toEqual(info);
        expect(closeCheckJson(closeCheck!)).toEqual({
            running: [{ processId: 'c2', status: 'running' }], waiting: [{ processId: 'c1', questions: 2 }], repos: [{ name: 'app', uncommitted: true, unpushedCommits: 3 }],
        });
        await expect(client().getSandbox({ id: 'nope1' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('restores, adds a repo, opens PRs, parks and deletes', async () => {
        const update = (sandbox: { id: string; state?: SandboxState; repos?: string[] }, path: string, stopChats = false) =>
            client().updateSandbox({ sandbox, updateMask: { paths: [path] }, stopChats });
        expect((await update({ id: 'abc123', state: SandboxState.READY }, 'state')).sandbox).toMatchObject({ state: SandboxState.READY, serverLabel: 'Mac' });
        const have = (await client().getSandbox({ id: 'abc123' })).sandbox!.repos;
        await update({ id: 'abc123', repos: [...have, 'docs'] }, 'repos');
        expect(host.addRepo).toHaveBeenCalledWith('abc123', 'docs');
        await expect(update({ id: 'abc123', repos: [] }, 'repos')).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(update({ id: 'abc123', state: SandboxState.FAILED }, 'state')).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(update({ id: 'abc123' }, 'title')).rejects.toMatchObject({ code: Code.InvalidArgument });
        const { results } = await client().createSandboxPullRequests({ id: 'abc123', draft: true });
        expect(host.createPullRequests).toHaveBeenCalledWith('abc123', { draft: true });
        expect(results.map(r => [r.repo, r.outcome, r.error])).toEqual([
            ['app', SandboxPullRequestOutcome.CREATED, ''], ['docs', SandboxPullRequestOutcome.UNCOMMITTED, 'dirty'],
        ]);
        expect((await update({ id: 'abc123', state: SandboxState.PARKED }, 'state', true)).sandbox?.state).toBe(SandboxState.PARKED);
        expect(host.park).toHaveBeenCalledWith('abc123', { stopChats: true });
        await client().deleteSandbox({ id: 'abc123', force: true, purge: true });
        expect(host.remove).toHaveBeenCalledWith('abc123', { force: true, purge: true });
        await expect(client().deleteSandbox({ id: 'abc123' })).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: 'chats still run' });
        await expect(update({ id: '../x', state: SandboxState.READY }, 'state')).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('lists, starts, applies and forgets project sandbox threads', async () => {
        const [listed] = (await client().listSandboxThreads({ projectId: 'p1' })).threads;
        expect(sandboxThreadJson(listed)).toEqual(thread);
        const { thread: started } = await client().createSandboxThread({ projectId: 'p1', content: 'fix it', mode: 'ask' });
        expect(threads.start).toHaveBeenCalledWith('p1', { content: 'fix it', mode: 'ask' });
        expect(started?.state).toBe(SandboxThreadState.PREPARING);
        const { results } = await client().applySandboxThread({ projectId: 'p1', id: 'rc1', mode: SandboxApplyMode.MERGE });
        expect(threads.apply).toHaveBeenCalledWith('p1', 'rc1', { mode: 'merge' });
        expect(results[0]).toMatchObject({ repo: 'app', outcome: SandboxApplyOutcome.APPLIED, commit: 'abc' });
        await client().deleteSandboxThread({ projectId: 'p1', id: 'rc1' });
        await expect(client().deleteSandboxThread({ projectId: 'p1', id: 'rc2' })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(client().listSandboxThreads({ projectId: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('stamps each listed thread and sandbox chat with its project pin', async () => {
        const pinnedThreads = vi.fn(() => ({ 'sandbox:rc1:c2': '2026-12-14T08:00:00.000Z', 'sandbox:rc9': '2026-12-14T09:00:00.000Z' }));
        deps.pinnedThreads = pinnedThreads;
        const [listed] = (await client().listSandboxThreads({ projectId: 'p1' })).threads;
        expect(pinnedThreads).toHaveBeenCalledWith('p1');
        expect(listed.pinnedAt).toBeUndefined();
        expect(listed.sandboxChats[0].pinnedAt && timestampDate(listed.sandboxChats[0].pinnedAt).toISOString()).toBe('2026-12-14T08:00:00.000Z');
        pinnedThreads.mockReturnValue({ 'sandbox:rc1': '2026-12-14T10:00:00.000Z' } as never);
        const [again] = (await client().listSandboxThreads({ projectId: 'p1' })).threads;
        expect(again.pinnedAt && timestampDate(again.pinnedAt).toISOString()).toBe('2026-12-14T10:00:00.000Z');
        expect(again.sandboxChats[0].pinnedAt).toBeUndefined();
    });

    it('answers Unavailable before the host exists', async () => {
        deps.host = undefined;
        deps.threads = undefined;
        await expect(client().getSandboxCapacity({})).rejects.toMatchObject({ code: Code.Unavailable });
        await expect(client().listSandboxThreads({ projectId: 'p1' })).rejects.toMatchObject({ code: Code.Unavailable });
    });

    it('passes uploaded images to the first message and validates them before starting', async () => {
        const attachment = { name: 'screen.png', mimeType: 'image/png', data: new Uint8Array([1, 2, 3]), sizeBytes: 999n };
        await client().createSandboxThread({ projectId: 'p1', content: 'fix this', attachments: [attachment] });
        expect(threads.start).toHaveBeenCalledWith('p1', {
            content: 'fix this', attachments: [{ name: 'screen.png', mimeType: 'image/png', size: 3, dataUrl: 'data:image/png;base64,AQID' }],
        });
        threads.start.mockClear();
        await expect(client().createSandboxThread({ projectId: 'p1', content: 'fix this', attachments: Array(11).fill(attachment) }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().createSandboxThread({ projectId: 'p1', content: 'fix this', attachments: [{ ...attachment, name: '' }] }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().createSandboxThread({ projectId: 'p1', content: 'fix this', attachments: [{ ...attachment, data: new Uint8Array(10 * 1024 * 1024 + 1) }] }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
        expect(threads.start).not.toHaveBeenCalled();
    });
});
