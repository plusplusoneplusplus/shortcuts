/**
 * ServerService container session RPCs over the real ops and an in-memory store.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Code } from '@connectrpc/connect';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import { ContainerSessionStore } from '../../../src/server/container-sessions/container-session-store';
import { createContainerSessionOps } from '../../../src/server/container-sessions/container-session-ops';
import { createContainerMethods } from '../../../src/server/rpc/container-rpc';

describe('container session RPCs', () => {
    let methods: any;
    let forwardMessage: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        const store = new ContainerSessionStore(new Database(':memory:'));
        forwardMessage = vi.fn(async () => 'proc-1');
        const ops = createContainerSessionOps({
            store,
            classifierDeps: { invokeClassifier: async () => '{}' },
            getAgents: async () => [],
            forwardMessage,
        });
        methods = createContainerMethods({ sessions: () => ops });
    });

    it('creates, lists, overrides routing, sends and deletes a session', async () => {
        const { session } = await methods.createContainerSession({});
        expect(session.id).toMatch(/^csess_/);
        expect(session.closed).toBe(false);
        expect((await methods.listContainerSessions({ pageSize: 0, offset: 0 })).sessions.map((s: any) => s.id)).toEqual([session.id]);

        const updated = await methods.updateContainerSession({ id: session.id, routingOverride: { agentId: 'agent-1', repoId: 'ws-1' } });
        expect(updated.session.routingOverride).toMatchObject({ agentId: 'agent-1', repoId: 'ws-1' });

        const { turn } = await methods.sendContainerSessionMessage({ id: session.id, content: 'hello' });
        expect(forwardMessage).toHaveBeenCalledWith('agent-1', 'ws-1', 'hello', null);
        expect(turn).toMatchObject({ content: 'hello', chatId: 'proc-1', routing: { agentId: 'agent-1', repoId: 'ws-1' } });
        expect((await methods.getContainerSession({ id: session.id })).session.turns).toHaveLength(1);

        await methods.deleteContainerSession({ id: session.id });
        await expect(methods.getContainerSession({ id: session.id })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('refuses an empty message and unknown ids', async () => {
        const { session } = await methods.createContainerSession({});
        await expect(methods.sendContainerSessionMessage({ id: session.id, content: '  ' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(methods.deleteContainerSession({ id: 'csess_missing' })).rejects.toMatchObject({ code: Code.NotFound });
    });
});
