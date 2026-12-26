import * as http from 'http';
import { once } from 'events';
import type { AddressInfo } from 'net';
import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { hasTerminals, terminalFrontRegistration } from '../../../src/server/terminal/front-terminals';
import { createMissingTerminalSockets } from '../../../src/server/terminal/missing-terminal-sockets';
import { createMockProcessStore } from '../../helpers/mock-process-store';

describe('terminals that coc-server owns', () => {
    it('asks coc-server whether a repo has any', async () => {
        const call = vi.fn(async () => true as never);
        expect(await hasTerminals('ws', { call, configured: true })).toBe(true);
        expect(call).toHaveBeenCalledExactlyOnceWith('terminals', 'has-any', { repoId: 'ws' });
        expect(await hasTerminals('ws', { call, configured: false })).toBe(false);
        expect(call).toHaveBeenCalledTimes(1);
    });

    it('says where a repo is', async () => {
        const store = createMockProcessStore();
        vi.mocked(store.getWorkspaces).mockResolvedValue([{ id: 'ws', name: 'Repo', rootPath: '/repo' }]);
        const query = terminalFrontRegistration({ dataDir: '/data', store, terminalsEnabled: true }).queries!['terminal-context'];
        expect(await query({ repoId: 'ws' })).toEqual({ enabled: true, dataDir: '/data', rootPath: '/repo' });
        expect(await query({ repoId: 'none' })).toEqual({ enabled: true, dataDir: '/data', rootPath: undefined });
    });
});

it('tells a page that opens a terminal what a Node server without coc-server is missing, then closes', async () => {
    const sockets = createMissingTerminalSockets();
    const server = http.createServer().on('upgrade', (req, socket, head) => sockets.handleUpgrade(req, socket, head));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const page = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/terminal?workspaceId=ws`);
    const closed = once(page, 'close');
    const [data] = await once(page, 'message');
    expect(JSON.parse(String(data))).toEqual({ type: 'terminal-error', sessionId: null, message: expect.stringMatching(/^Terminals need CoC's Rust server\. Restart CoC/) });
    expect((await closed)[0]).toBe(4001);
    sockets.closeAll();
    await new Promise<void>(resolve => server.close(() => resolve()));
});
