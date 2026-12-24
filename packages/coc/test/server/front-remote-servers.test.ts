import { describe, expect, it, vi } from 'vitest';
import { Code, createClient, createRouterTransport } from '@connectrpc/connect';
import { RemoteServerKind, ServerService } from '@plusplusoneplusplus/coc-api';
import { createRemoteServerMethods } from '../../src/server/rpc/remote-server-service';
import { FrontRemoteServers, remoteServersFrontRegistration } from '../../src/server/servers/front-remote-servers';
import { frontOwnedRemoteServers } from '../../src/server/servers/remote-servers';

const box = { id: 's1', label: 'Box', kind: 'url', url: 'http://box', status: 'online', serverIdentity: 'box-1', addedAt: 1, updatedAt: 1 };

function setup(answers: Record<string, unknown>) {
    const call = vi.fn(async (_store: string, op: string) => answers[op] as never);
    const servers = new FrontRemoteServers({ call });
    const remoteServers = frontOwnedRemoteServers(servers, {});
    const api = createClient(ServerService, createRouterTransport(router => router.service(ServerService, createRemoteServerMethods({ remoteServers }))));
    return { call, servers, api };
}

describe('remote servers that coc-server owns', () => {
    it('keeps the list coc-server sends and has it checked now and then', async () => {
        const { call, servers } = setup({ open: { value: [box] }, list: { value: [] } });
        await servers.open();
        expect(servers.list()).toEqual([box]);
        expect(servers.list()).toEqual([box]);
        expect(call.mock.calls.map(([, op]) => op)).toEqual(['open', 'list']);
        // coc-server knows which probes are due, so it hears of the next reader soon.
        const later = Date.now() + 1_000;
        const now = vi.spyOn(Date, 'now').mockReturnValue(later);
        servers.list();
        now.mockRestore();
        expect(call.mock.calls.map(([, op]) => op)).toEqual(['open', 'list', 'list']);

        const onRemoteServerChanged = vi.fn();
        const events = remoteServersFrontRegistration({ remoteServers: servers, onRemoteServerChanged }).events!;
        await events['remote-servers-listed'].handle({ servers: JSON.stringify([{ ...box, status: 'offline' }]) });
        expect(servers.getServer('s1')).toMatchObject({ status: 'offline' });
        expect(onRemoteServerChanged).not.toHaveBeenCalled();
        await events['remote-servers-changed'].handle({ servers: '[]', serverId: 's1', action: 'removed' });
        expect(servers.list()).toEqual([]);
        expect(onRemoteServerChanged).toHaveBeenCalledExactlyOnceWith('s1', 'removed');
    });

    it('answers the calls left to Node with what coc-server says', async () => {
        const { call, api } = setup({
            create: { value: box }, remove: { value: null },
            restart: { error: { kind: 'unavailable', message: 'Failed to restart remote server "Box": HTTP 502' } },
            test: { error: { kind: 'invalid', message: 'url must be valid' } },
            health: { error: { kind: 'not_found', message: 'server s1 not found' } },
        });
        const input = { kind: RemoteServerKind.URL, label: 'Box', address: 'http://box' };
        expect((await api.createRemoteServer(input)).server).toMatchObject({ id: 's1', address: 'http://box' });
        expect(call).toHaveBeenLastCalledWith('remote_servers', 'create', { input: { kind: 'url', label: 'Box', url: 'http://box' } }, expect.any(Number));
        await api.deleteRemoteServer({ id: 's1' });
        await expect(api.runRemoteServer({ id: 's1', action: 2 })).rejects.toMatchObject({ code: Code.Unavailable, rawMessage: 'Failed to restart remote server "Box": HTTP 502' });
        await expect(api.createRemoteServer({ ...input, validateOnly: true })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(api.getRemoteServer({ id: 's1' })).rejects.toMatchObject({ code: Code.NotFound });
    });
});
