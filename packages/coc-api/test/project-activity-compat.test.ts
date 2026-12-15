import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { ChatService, GitService, createCocClient, createCocTransport, createProjectActivityFacade } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('project activity compat facade', () => {
    let server: MockCocServer;
    const facade = () => {
        const transport = createCocTransport({ baseUrl: server.url });
        return createProjectActivityFacade({ chats: createCocClient(ChatService, transport), git: createCocClient(GitService, transport) });
    };

    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });

    it('answers the old project chat feed shape with owner-tagged rows', async () => {
        const feed = await facade().chats('proj-coc', { limit: 2 });
        expect(feed.groupId).toBe('proj-coc');
        expect(feed.sources.map(s => [s.workspaceId, s.role])).toEqual([['proj-coc', 'group'], ['repo-shortcuts', 'member'], ['repo-ios', 'member']]);
        expect(feed.running.map(r => r.id)).toContain('chat-coc-api');
        expect(feed.running.every(r => r.ownerWorkspaceId === 'proj-coc')).toBe(true);
        expect(feed.history).toHaveLength(2);
        expect(feed.hasMore).toBe(true);
        expect(feed.counts.byOwner['proj-coc']).toBe(feed.counts.total);
        const next = await facade().chats('proj-coc', { limit: 2, cursor: feed.nextCursor });
        expect(next.running).toEqual([]);
        expect(next.history.map(r => r.id)).not.toContain(feed.history[0]!.id);
    });

    it('rejects a cursor from other filters and an unknown project', async () => {
        const feed = await facade().chats('proj-coc', { limit: 1 });
        await expect(facade().chats('proj-coc', { limit: 1, cursor: feed.nextCursor, statuses: ['failed'] }))
            .rejects.toSatisfy((e: unknown) => e instanceof ConnectError && e.code === Code.FailedPrecondition);
        await expect(facade().chats('no-such-project')).rejects.toSatisfy((e: unknown) => e instanceof ConnectError && e.code === Code.NotFound);
    });

    it('pulls every member of a project in member order', async () => {
        const { results } = await facade().pullAll('proj-coc');
        expect(results.map(r => r.workspaceId)).toEqual(['repo-shortcuts', 'repo-ios']);
        expect(results.every(r => typeof r.outcome === 'string' && r.outcome.length > 0)).toBe(true);
    });
});
