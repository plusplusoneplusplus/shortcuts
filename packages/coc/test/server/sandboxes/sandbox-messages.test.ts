import { describe, expect, it } from 'vitest';
import { fromBinary, toBinary } from '@bufbuild/protobuf';
import { RunLocationKind, SandboxChatSchema, SandboxState, SandboxThreadSchema, SandboxThreadState } from '@plusplusoneplusplus/coc-api';
import { sandboxChatJson, sandboxChatMessage, sandboxThreadJson, sandboxThreadMessage } from '../../../src/server/sandboxes/sandbox-messages';

describe('sandbox thread messages', () => {
    it('carries the limit provider and retry time across a connected server, tolerating an older host', () => {
        const chat = { processId: 'p', status: 'failed', usageLimitRetryAt: '2026-12-21T09:07:00.000Z', usageLimitProvider: 'claude' };
        expect(sandboxChatJson(fromBinary(SandboxChatSchema, toBinary(SandboxChatSchema, sandboxChatMessage(chat))))).toEqual(chat);
        expect(sandboxChatJson(sandboxChatMessage({ processId: 'p', status: 'failed' })).usageLimitProvider).toBeUndefined();
    });
    const thread = {
        id: 'rc1', projectId: 'group-p', serverId: 'devbox', sandboxId: 'sb1', workspaceId: 'sandbox-sb1', title: 'Fix it',
        state: 'started' as const, processId: 'p1', createdAt: '2026-12-13T10:00:00.000Z', updatedAt: '2026-12-13T10:00:00.000Z',
    };
    const roundTrip = (json: Parameters<typeof sandboxThreadMessage>[0]) =>
        sandboxThreadJson(fromBinary(SandboxThreadSchema, toBinary(SandboxThreadSchema, sandboxThreadMessage(json))));

    it('keeps a deleted sandbox\'s status and resolve time, apart from a closed one and from no live status', () => {
        expect(sandboxThreadMessage({ ...thread, sandboxStatus: 'removed' }).sandboxState).toBe(SandboxState.REMOVED);
        expect(roundTrip({ ...thread, sandboxStatus: 'removed', resolvedAt: '2026-12-14T00:00:00.000Z' }))
            .toMatchObject({ sandboxStatus: 'removed', resolvedAt: '2026-12-14T00:00:00.000Z' });
        expect(roundTrip({ ...thread, sandboxStatus: 'parked' })).toMatchObject({ sandboxStatus: 'parked' });
        expect(roundTrip(thread).sandboxStatus).toBeUndefined();
    });

    it('names the branches that hold a closed sandbox\'s work', () => {
        const parked = { ...thread, branch: 'coc/old', sandboxStatus: 'parked' as const, keptBranches: ['coc/next'] };
        expect(roundTrip(parked).keptBranches).toEqual(['coc/next']);
        expect(sandboxThreadMessage(parked).runLocation?.branch).toBe('coc/next');
        expect(roundTrip({ ...thread, branch: 'coc/old' }).keptBranches).toBeUndefined();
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

    it('fills SandboxThread.run_location from the thread', () => {
        const local = sandboxThreadMessage({ ...thread, serverId: 'local', branch: 'coc/x', sandboxStatus: 'ready' }, 'box');
        expect(local.state).toBe(SandboxThreadState.STARTED);
        expect(local.runLocation).toMatchObject({ kind: RunLocationKind.SERVER_SANDBOX, machine: 'box', branch: 'coc/x', sandboxState: SandboxState.READY });
        const remote = sandboxThreadMessage({ ...thread, serverId: 'mac', serverLabel: 'Mac', online: false });
        expect(remote.runLocation).toMatchObject({ kind: RunLocationKind.REMOTE_SANDBOX, machine: 'Mac', unreachable: true });
    });
});
