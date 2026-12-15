import { describe, it, expect, vi } from 'vitest';
import { createServerActions } from '../../../src/server/servers/server-actions';
import { createUpdateRemoteServerTool } from '../../../src/server/llm-tools/update-remote-server-tool';

function source(kind: string, health: Record<string, unknown> = { status: 'online' }) {
    return {
        list: () => [{ id: 'box', label: 'Devbox', kind, status: 'offline' }] as any,
        reconnect: vi.fn(async () => ({ status: 'online' }) as any),
        healthById: vi.fn(async () => health as any),
    };
}

describe('update_remote_server', () => {
    it.each(['ssh', 'devtunnel'])('reconnects a %s server and reports health', async kind => {
        const remoteServers = source(kind);
        const update = createServerActions({ remoteServers });
        expect(await update('box', 'reconnect')).toEqual({ id: 'box', name: 'Devbox', kind, action: 'reconnect', connection: 'online' });
        expect(remoteServers.reconnect).toHaveBeenCalledWith('box');
        expect(remoteServers.healthById).toHaveBeenCalledWith('box');
    });

    it('reports the error when the server is still down', async () => {
        const update = createServerActions({ remoteServers: source('ssh', { status: 'offline', error: 'ssh: timeout' }) });
        expect(await update('box', 'reconnect')).toMatchObject({ connection: 'offline', error: 'ssh: timeout' });
    });

    it('rejects local, URL-only, unknown servers and unknown actions without reconnecting', async () => {
        const url = source('url');
        const update = createServerActions({ remoteServers: url });
        await expect(update('local', 'reconnect')).rejects.toThrow('this machine');
        await expect(update('box', 'reconnect')).rejects.toThrow('reached by URL');
        await expect(update('nope', 'reconnect')).rejects.toThrow('No remote server');
        await expect(update('box', 'restart')).rejects.toThrow('Unknown action');
        expect(url.reconnect).not.toHaveBeenCalled();
    });

    it('allows one action per server every 30s', async () => {
        let t = 1_000_000;
        const remoteServers = source('devtunnel');
        const update = createServerActions({ remoteServers, now: () => t });
        await update('box', 'reconnect');
        t += 10_000;
        await expect(update('box', 'reconnect')).rejects.toThrow('try again in 20s');
        t += 20_000;
        await update('box', 'reconnect');
        expect(remoteServers.reconnect).toHaveBeenCalledTimes(2);
    });

    it('chat tool returns errors instead of throwing', async () => {
        const { tool } = createUpdateRemoteServerTool(createServerActions({ remoteServers: source('url') }));
        expect(tool.name).toBe('update_remote_server');
        expect(await (tool.handler as any)({ server: 'box', action: 'reconnect' }, {})).toEqual({ error: expect.stringContaining('reached by URL') });
    });
});
