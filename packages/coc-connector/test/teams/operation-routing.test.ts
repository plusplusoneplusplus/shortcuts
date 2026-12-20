import { describe, expect, it, vi } from 'vitest';
import { RoutedTeamsOperations, type TeamsOperations, type TeamsOperationRoutes } from '@plusplusoneplusplus/coc-native';

const body = { content: 'hello', contentType: 'text' as const };
const channel = { kind: 'channel' as const, teamId: 'team', channelId: 'channel' };
const routes: TeamsOperationRoutes = {
    selfSend: 'ic3', chatSend: 'ic3', channelSend: 'graph', channelReply: 'graph', channelLike: 'ic3',
};
function backend(kind: 'graph' | 'ic3'): TeamsOperations {
    return { backend: kind, connectionId: 'connection', support: vi.fn(() => ({ supported: true })),
        send: vi.fn(), reply: vi.fn(), react: vi.fn(), dispose: vi.fn() };
}

describe('Teams operation routing', () => {
    it.each(Object.keys(routes))('rejects runtime MCP route %s before any messaging', key => {
        const graph = backend('graph');
        expect(() => new RoutedTeamsOperations({ ...routes, [key]: 'mcp' }, [graph]))
            .toThrow('Teams messaging backends must be graph or ic3');
        expect(graph.send).not.toHaveBeenCalled();
    });
    it('rejects an injected MCP backend even with valid routes', () => {
        expect(() => new RoutedTeamsOperations(routes, [{ ...backend('graph'), backend: 'mcp' } as any]))
            .toThrow('Teams messaging backends must be graph or ic3');
    });
    it('snapshots routes per workspace and routes Graph channels and IC3 self/chat independently', async () => {
        const graph = backend('graph'), ic3 = backend('ic3');
        const selected = { ...routes };
        const first = new RoutedTeamsOperations(selected, [graph, ic3]);
        const otherGraph = backend('graph');
        const second = new RoutedTeamsOperations(routes, [otherGraph]);
        selected.channelSend = 'ic3';
        await first.send(channel, body);
        await first.reply({ destination: channel, backend: 'graph', connectionId: 'connection', messageId: 'root' }, body);
        await first.send({ kind: 'self' }, body);
        await first.send({ kind: 'chat', chatId: 'chat' }, body);
        expect(graph.send).toHaveBeenCalledExactlyOnceWith(channel, body, undefined);
        expect(graph.reply).toHaveBeenCalledOnce();
        expect(ic3.send).toHaveBeenCalledTimes(2);
        await expect(second.send({ kind: 'self' }, body)).rejects.toMatchObject({ code: 'unavailable' });
        expect(otherGraph.send).not.toHaveBeenCalled();
    });
    it('never falls back after a selected backend fails', async () => {
        const graph = backend('graph'), ic3 = backend('ic3');
        vi.mocked(graph.send).mockRejectedValue(new Error('lost response'));
        const router = new RoutedTeamsOperations(routes, [graph, ic3]);
        await expect(router.send(channel, body)).rejects.toThrow('lost response');
        expect(graph.send).toHaveBeenCalledOnce();
        expect(ic3.send).not.toHaveBeenCalled();
    });
    it('rejects duplicate backends', () => {
        expect(() => new RoutedTeamsOperations(routes, [backend('graph'), backend('graph')])).toThrow();
    });
});
