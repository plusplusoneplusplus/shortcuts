import * as http from 'http';
import type { AddressInfo } from 'net';
import { once } from 'events';
import { WebSocket, WebSocketServer } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { protectWebSocketMessage } from '../../../src/server/shared/websocket-message';
import { getServerLogger } from '../../../src/server/logging/server-logger';

describe('WebSocket message boundary', () => {
    it.each(['sync', 'async'])('logs a %s failure and closes only its connection', async kind => {
        const log = vi.spyOn(getServerLogger(), 'error');
        const server = http.createServer((_req, res) => res.end('ok'));
        const wss = new WebSocketServer({ server });
        const error = new Error('test handler failure');
        wss.on('connection', socket => {
            socket.on('message', protectWebSocketMessage(socket, (data: Buffer) => {
                if (String(data) === 'ok') {socket.send('ok'); return;}
                if (kind === 'sync') {throw error;}
                return Promise.reject(error);
            }));
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const broken = new WebSocket(url.replace('http:', 'ws:'));
        const healthy = new WebSocket(url.replace('http:', 'ws:'));
        try {
            await Promise.all([once(broken, 'open'), once(healthy, 'open')]);
            const closed = once(broken, 'close');
            broken.send('fail');
            expect((await closed)[0]).toBe(1011);
            expect(log).toHaveBeenCalledWith({ err: error }, 'WebSocket message handler error');
            const reply = once(healthy, 'message');
            healthy.send('ok');
            expect(String((await reply)[0])).toBe('ok');
            expect(await (await fetch(url)).text()).toBe('ok');
        } finally {
            broken.terminate();
            healthy.terminate();
            log.mockRestore();
            await new Promise<void>(resolve => wss.close(() => resolve()));
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });
});
