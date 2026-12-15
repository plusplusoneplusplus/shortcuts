import { describe, expect, it } from 'vitest';
import { fromBinary, toBinary } from '@bufbuild/protobuf';
import { SandboxState, SandboxThreadSchema } from '../src/gen/coc/v1/sandbox_pb';
import { sandboxThreadJson, sandboxThreadMessage } from '../src/sandboxes-compat';

describe('sandbox thread messages', () => {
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
});
