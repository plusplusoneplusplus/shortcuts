import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChatService, ProjectService, createChatListFacade, createCocClient, createCocTransport } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('createChatListFacade (REST shapes over ProjectService)', () => {
    let server: MockCocServer;
    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });
    const facade = () => {
        const transport = createCocTransport({ baseUrl: server.url });
        return createChatListFacade(createCocClient(ProjectService, transport), createCocClient(ChatService, transport));
    };

    it('creates folders on top, updates and deletes them', async () => {
        const c = facade();
        const first = (await c.createChatFolder('repo-x', { name: 'One' })).folder;
        expect(first).toMatchObject({ name: 'One', color: 'blue', sortIndex: 0 });
        expect(typeof first.createdAt).toBe('string');
        const second = (await c.createChatFolder('repo-x', { name: 'Two', color: 'red' })).folder;
        expect((await c.listChatFolders('repo-x')).folders.map(f => f.id)).toEqual([second.id, first.id]);
        expect((await c.updateChatFolder('repo-x', first.id, { name: 'Uno', sortIndex: -1 })).folder).toMatchObject({ name: 'Uno', sortIndex: -1 });
        await expect(c.updateChatFolder('repo-x', first.id, { color: 'neon' })).rejects.toThrow(/color/);

        await c.setGroupFolder('repo-x', 'ralph-session', 's1', second.id);
        expect(await c.listGroupFolders('repo-x')).toMatchObject({ groups: { 'ralph-session:s1': second.id } });
        expect(await c.deleteChatFolder('repo-x', second.id)).toEqual({ deleted: true, unfiled: [], unfiledGroups: ['ralph-session:s1'] });
        expect((await c.listGroupFolders('repo-x')).assignments).toEqual([]);
    });

    it('pins groups and reorders pins', async () => {
        const c = facade();
        const { pin } = await c.pinGroup('repo-y', 'ralph-session', 'r1', true);
        expect(pin).toMatchObject({ type: 'ralph-session', groupId: 'r1' });
        expect((await c.listGroupPins('repo-y')).pins).toHaveLength(1);
        const order = await c.setPinOrder('repo-y', [{ kind: 'group', type: 'ralph-session', groupId: 'r1' }, { kind: 'chat', id: 'nope' }]);
        expect(order.chats).toEqual([]);
        expect(order.groups).toMatchObject([{ type: 'ralph-session', groupId: 'r1' }]);
        expect(await c.pinGroup('repo-y', 'ralph-session', 'r1', false)).toEqual({ pin: null });
        expect((await c.listGroupPins('repo-y')).pins).toEqual([]);
    });

    it('records read times and counts unread', async () => {
        const c = facade();
        const map = await c.updateMany('repo-z', [{ processId: 'p1', seenAt: '2026-01-02T03:04:05.000Z' }]);
        expect(map).toEqual({});
        expect(await c.getUnseenCount('repo-z')).toEqual({ unseenCount: 0 });
    });
});
