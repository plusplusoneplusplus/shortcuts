import { describe, expect, it, vi } from 'vitest';
import { FrontRemoteServers, remoteServersFrontRegistration } from '../../src/server/servers/front-remote-servers';

const box = { id: 's1', label: 'Box', kind: 'url', url: 'http://box', status: 'online', serverIdentity: 'box-1', addedAt: 1, updatedAt: 1 };

function setup(answers: Record<string, unknown>, configured = true) {
    const call = vi.fn(async (_store: string, op: string) => answers[op] as never);
    const servers = new FrontRemoteServers({ call, configured });
    return { call, servers };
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

    it('hands refusals on', async () => {
        const { call, servers } = setup({
            open: { value: [] }, reconnect: { error: { kind: 'unavailable', message: 'Box does not answer' } },
            health: { error: { kind: 'not_found', message: 'server s1 not found' } },
        });
        await expect(servers.reconnect('s1')).rejects.toThrow('Box does not answer');
        expect(call).toHaveBeenLastCalledWith('remote_servers', 'reconnect', { id: 's1' }, expect.any(Number));
        expect(await servers.healthById('s1')).toBeUndefined();
    });

    it('has none on a Node server without coc-server', async () => {
        const { call, servers } = setup({}, false);
        await servers.open();
        expect(servers.list()).toEqual([]);
        expect(call).not.toHaveBeenCalled();
    });
});
