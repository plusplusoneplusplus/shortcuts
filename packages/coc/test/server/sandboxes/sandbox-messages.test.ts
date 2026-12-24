import { describe, expect, it } from 'vitest';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { RunLocationKind, SandboxChatSchema, SandboxSchema, SandboxState, SandboxThreadReportState, SandboxThreadSchema, SandboxThreadState } from '@plusplusoneplusplus/coc-api';
import { sandboxChatJson, sandboxChatMessage, sandboxJson, sandboxListMessage, sandboxMessage, sandboxThreadJson, sandboxThreadMessage } from '../../../src/server/sandboxes/sandbox-messages';

describe('sandbox thread messages', () => {
    it('omits origin instructions from list rows but keeps them on one-sandbox reads', () => {
        const sandbox = {
            id: 'sb1', title: 'Fix it', status: 'ready' as const, workspaceId: 'sandbox-sb1', rootPath: '/sb/sb1', branch: 'coc/fix',
            repos: [], createdAt: '2026-12-13T10:00:00.000Z', updatedAt: '2026-12-13T10:00:00.000Z', chats: [],
            origin: { server: 'srv-a', project: 'p1', instructions: 'Keep PRs small.' },
        };
        const roundTrip = (message: ReturnType<typeof sandboxMessage>) => sandboxJson(fromBinary(SandboxSchema, toBinary(SandboxSchema, message)));
        expect(roundTrip(sandboxListMessage(sandbox)).origin).toEqual({ server: 'srv-a', project: 'p1' });
        expect(roundTrip(sandboxMessage(sandbox)).origin).toEqual(sandbox.origin);
    });

    it('carries the limit provider and retry time across a connected server, tolerating an older host', () => {
        const chat = { processId: 'p', status: 'failed', usageLimitRetryAt: '2026-12-21T09:07:00.000Z', usageLimitProvider: 'claude' };
        expect(sandboxChatJson(fromBinary(SandboxChatSchema, toBinary(SandboxChatSchema, sandboxChatMessage(chat))))).toEqual(chat);
        expect(sandboxChatJson(sandboxChatMessage({ processId: 'p', status: 'failed' })).usageLimitProvider).toBeUndefined();
        const asking = { processId: 'p', status: 'completed', pendingAskUserCount: 1, pendingAskUserBatchId: 'b1' };
        expect(sandboxChatJson(fromBinary(SandboxChatSchema, toBinary(SandboxChatSchema, sandboxChatMessage(asking))))).toEqual(asking);
    });
    const thread = {
        id: 'rc1', projectId: 'group-p', serverId: 'devbox', sandboxId: 'sb1', workspaceId: 'sandbox-sb1', title: 'Fix it',
        state: 'started' as const, processId: 'p1', createdAt: '2026-12-13T10:00:00.000Z', updatedAt: '2026-12-13T10:00:00.000Z',
    };
    const roundTrip = (json: Parameters<typeof sandboxThreadMessage>[0]) =>
        sandboxThreadJson(fromBinary(SandboxThreadSchema, toBinary(SandboxThreadSchema, sandboxThreadMessage(json))));

    it('preserves a suppressed report state across connected servers', () => {
        const reported = { ...thread, report: { state: 'suppressed' as const, reportedAt: '2026-12-14T00:00:00.000Z' } };
        expect(sandboxThreadMessage(reported).report?.state).toBe(SandboxThreadReportState.SUPPRESSED);
        expect(roundTrip(reported).report).toEqual(reported.report);
    });

    it('keeps a deleted sandbox\'s status and resolve time, apart from a closed one and from no live status', () => {
        expect(sandboxThreadMessage({ ...thread, sandboxStatus: 'removed' }).sandboxState).toBe(SandboxState.REMOVED);
        expect(roundTrip({ ...thread, sandboxStatus: 'removed', resolvedAt: '2026-12-14T00:00:00.000Z' }))
            .toMatchObject({ sandboxStatus: 'removed', resolvedAt: '2026-12-14T00:00:00.000Z' });
        expect(roundTrip({ ...thread, sandboxStatus: 'parked' })).toMatchObject({ sandboxStatus: 'parked' });
        expect(roundTrip(thread).sandboxStatus).toBeUndefined();
    });

    it('carries the commits not pushed, and leaves the field out when there are none or the host is older', () => {
        expect(roundTrip({ ...thread, unpushedCommits: 3 }).unpushedCommits).toBe(3);
        expect(roundTrip(thread)).not.toHaveProperty('unpushedCommits');
        const sandbox = { id: 'sb1', title: 'Fix it', status: 'parked' as const, workspaceId: 'sandbox-sb1', rootPath: '/sb/sb1', branch: 'coc/fix', repos: [], createdAt: thread.createdAt, updatedAt: thread.updatedAt, chats: [] };
        const via = (extra: object) => sandboxJson(fromBinary(SandboxSchema, toBinary(SandboxSchema, sandboxMessage({ ...sandbox, ...extra }))));
        expect(via({ unpushedCommits: 2 }).unpushedCommits).toBe(2);
        expect(via({})).not.toHaveProperty('unpushedCommits');
    });

    it('names the branches that hold a closed sandbox\'s work', () => {
        const parked = { ...thread, branch: 'coc/old', sandboxStatus: 'parked' as const, keptBranches: ['coc/next'] };
        expect(roundTrip(parked).keptBranches).toEqual(['coc/next']);
        expect(sandboxThreadMessage(parked).runLocation?.branch).toBe('coc/next');
        expect(roundTrip({ ...thread, branch: 'coc/old' }).keptBranches).toBeUndefined();
    });

    it('carries startup timings: a sandbox\'s steps, its first chat\'s queue time, a thread\'s milestones', () => {
        const startup = { steps: [{ step: 'clone' as const, repo: 'app', ms: 4200 }, { step: 'submodules' as const, repo: 'app', ms: 300 }, { step: 'setup' as const, repo: 'app', ms: 900, failed: true }], totalMs: 5300 };
        const sandbox = {
            id: 'sb1', title: 'Fix it', status: 'ready' as const, workspaceId: 'sandbox-sb1', rootPath: '/sb/sb1', branch: 'coc/fix', repos: [],
            createdAt: '2026-12-13T10:00:00.000Z', updatedAt: '2026-12-13T10:00:05.000Z', chats: [],
            firstChat: { state: 'started' as const, processId: 'p1', queuedAt: '2026-12-13T10:00:06.000Z' }, startup,
        };
        expect(sandboxJson(fromBinary(SandboxSchema, toBinary(SandboxSchema, sandboxMessage(sandbox))))).toMatchObject({
            startup, firstChat: { queuedAt: '2026-12-13T10:00:06.000Z' },
        });
        const timed = { ...thread, startup, recordMs: 120, chatQueuedAt: '2026-12-13T10:00:06.000Z', chatStartedAt: '2026-12-13T10:00:07.000Z' };
        expect(roundTrip(timed)).toMatchObject({ startup, recordMs: 120, chatQueuedAt: timed.chatQueuedAt, chatStartedAt: timed.chatStartedAt });
        // Untimed (older) threads and sandboxes stay untimed.
        expect(roundTrip(thread)).not.toHaveProperty('startup');
        expect(roundTrip(thread)).not.toHaveProperty('recordMs');
        const chat = { processId: 'p', status: 'running', startedAt: '2026-12-13T10:00:07.000Z' };
        expect(sandboxChatJson(sandboxChatMessage(chat))).toEqual(chat);
    });

    it('says a thread\'s host is offline instead of leaving it unknown', () => {
        expect(roundTrip({ ...thread, online: false }).online).toBe(false);
        expect(roundTrip({ ...thread, online: true }).online).toBe(true);
    });

    it('carries the artifacts a thread and the other chats in its sandbox saved', () => {
        const artifacts = [{ id: 'a1', title: 'Findings', kind: 'markdown' }];
        const back = roundTrip({ ...thread, artifacts, sandboxChats: [{ processId: 'p2', status: 'completed', artifacts: [{ id: 'a2', title: 'Mock', kind: 'html' }] }] });
        expect(back.artifacts).toEqual(artifacts);
        expect(back.sandboxChats?.[0].artifacts).toEqual([{ id: 'a2', title: 'Mock', kind: 'html' }]);
        expect(roundTrip(thread).artifacts).toBeUndefined();
    });

    it('keeps when an artifact last changed, so a project can list them newest first', () => {
        const artifacts = [{ id: 'a1', title: 'Findings', kind: 'markdown', updatedAt: '2026-01-02T03:04:05.000Z' }];
        expect(roundTrip({ ...thread, artifacts }).artifacts).toEqual(artifacts);
    });

    it('keeps artifact timestamps alongside usage-limit retries on the thread and its sandbox chats', () => {
        const artifacts = [{ id: 'a1', title: 'Partial findings', kind: 'markdown', updatedAt: '2026-12-15T10:00:00.000Z' }];
        const usageLimitRetryAt = '2026-12-21T09:07:00.000Z';
        const chat = { processId: 'p2', status: 'failed', usageLimitRetryAt, usageLimitProvider: 'codex', artifacts };
        const back = roundTrip({ ...thread, chatStatus: 'failed', usageLimitRetryAt, artifacts, sandboxChats: [chat] });
        expect(back.usageLimitRetryAt).toBe(usageLimitRetryAt);
        expect(back.artifacts).toEqual(artifacts);
        expect(back.sandboxChats).toEqual([chat]);
    });

    it('sends each pull request\'s number, read from its link', () => {
        const prs = sandboxThreadMessage({ ...thread, pullRequests: [
            { name: 'shortcuts', url: 'https://github.com/o/shortcuts/pull/1925', state: 'merged' },
            { name: 'odd', url: 'https://example.com/not-a-pr' },
        ] }).pullRequests;
        expect(prs.map(p => p.number)).toEqual([1925n, 0n]);
    });

    it('fills SandboxThread.run_location from the thread', () => {
        const local = sandboxThreadMessage({ ...thread, serverId: 'local', branch: 'coc/x', sandboxStatus: 'ready' }, 'box');
        expect(local.state).toBe(SandboxThreadState.STARTED);
        expect(local.runLocation).toMatchObject({ kind: RunLocationKind.SERVER_SANDBOX, machine: 'box', branch: 'coc/x', sandboxState: SandboxState.READY });
        const remote = sandboxThreadMessage({ ...thread, serverId: 'mac', serverLabel: 'Mac', online: false });
        expect(remote.runLocation).toMatchObject({ kind: RunLocationKind.REMOTE_SANDBOX, machine: 'Mac', unreachable: true });
    });
});


describe('sandbox first chat compaction wire settings', () => {
    it.each([{ enabled: true, thresholdTokens: 500_000 }, { enabled: false, thresholdTokens: 234_567 }])('round trips %j', async autoCompact => {
        const { createSandboxRequestMessage, createSandboxRequestJson } = await import('../../../src/server/sandboxes/sandbox-messages');
        const { CreateSandboxRequestSchema } = await import('@plusplusoneplusplus/coc-api');
        const request = { repos: [], firstChat: { content: 'Fix it', autoCompact } };
        expect(createSandboxRequestJson(fromBinary(CreateSandboxRequestSchema, toBinary(CreateSandboxRequestSchema, create(CreateSandboxRequestSchema, createSandboxRequestMessage(request)))))).toEqual(request);
    });

    describe('sandbox plugin snapshot wire validation', () => {
        it('rejects malformed snapshot JSON as invalid input', async () => {
            const { createSandboxRequestJson } = await import('../../../src/server/sandboxes/sandbox-messages');
            const { CreateSandboxRequestSchema } = await import('@plusplusoneplusplus/coc-api');
            const { Code } = await import('@connectrpc/connect');
            expect(() => createSandboxRequestJson(create(CreateSandboxRequestSchema, { pluginSnapshotJson: '{' })))
                .toThrow(expect.objectContaining({ code: Code.InvalidArgument }));
        });
    });
});
