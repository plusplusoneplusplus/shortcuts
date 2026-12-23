import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { describe, expect, it, vi } from 'vitest';
import { createPairingPort, createTunnelPhonePort } from '../../src/server/phone-gate';
import { createTailnetListener } from '../../src/server/tailnet-listener';
import { createRouter } from '../../src/server/shared/router';
import { installRequestBoundary } from '../../src/server/shared/request-boundary';
import { getServerLogger } from '../../src/server/logging/server-logger';
import { invalidAddresses, rawRequest, resetUpgrade } from './request-address-fixture';

describe('upgrade socket errors', () => {
    it('handles socket errors and leaves private query values out of error logs', async () => {
        const errorLog = vi.spyOn(getServerLogger(), 'error');
        const warningLog = vi.spyOn(getServerLogger(), 'warn');
        const server = http.createServer(createRouter({
            routes: [{ pattern: '/api/error', handler: () => { throw new Error('handler failure'); } }],
            spaHtml: 'ok',
        }));
        server.on('upgrade', (_req, socket) => socket.emit('error', new Error('test EPIPE')));
        installRequestBoundary(server);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        try {
            expect((await rawRequest(url, '/api/error?secret=private')).status).toBe(500);
            expect((await rawRequest(url, '/%ZZ?secret=private', true)).status).toBe(400);
            await expect(rawRequest(url, '/ws?secret=private', true)).rejects.toThrow('No HTTP response');
            expect((await rawRequest(url, '/')).status).toBe(200);
            expect(errorLog).toHaveBeenCalledWith(expect.objectContaining({ url: '/api/error' }), 'Request handler error');
            expect(errorLog).toHaveBeenCalledWith(expect.objectContaining({ url: '/%ZZ' }), 'Upgrade handler error');
            expect(warningLog).toHaveBeenCalledWith(expect.objectContaining({ url: '/ws' }), 'Upgrade socket error');
        } finally {
            errorLog.mockRestore();
            warningLog.mockRestore();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });
});

describe('request boundaries on phone ports', () => {
    it('rejects invalid addresses before the gates and continues serving', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-request-boundary-'));
        const main = http.createServer(createRouter({ routes: [], spaHtml: 'ok' }));
        main.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'));
        installRequestBoundary(main);
        await new Promise<void>(resolve => main.listen(0, '127.0.0.1', resolve));
        const mainPort = (main.address() as AddressInfo).port;
        const gate = (_door: unknown, req: http.IncomingMessage) => req.url === '/refuse' ? 'forbidden' as const : 'allow' as const;
        const pairing = createPairingPort(main, gate);
        const tunnel = createTunnelPhonePort(main, gate, dir, () => mainPort);
        const tailnet = createTailnetListener({
            main, dataDir: dir, host: '::1', getPort: () => mainPort, findAddress: () => '127.0.0.1', gate,
        });
        try {
            const ports = [await pairing.ensure(), await tunnel.ensure(), (await tailnet.ensureListening()).port];
            for (const port of ports) {
                const url = `http://127.0.0.1:${port}`;
                for (const [target, upgrade] of invalidAddresses) {
                    expect((await rawRequest(url, target, upgrade)).status, `${port} ${target}`).toBe(400);
                    expect((await rawRequest(url, '/')).status).toBe(200);
                }
                for (let attempt = 0; attempt < 15; attempt++) {
                    await resetUpgrade(url, '/refuse');
                    expect((await rawRequest(url, '/')).status).toBe(200);
                }
            }
        } finally {
            await pairing.close();
            await tunnel.close();
            await tailnet.close();
            await new Promise<void>(resolve => main.close(() => resolve()));
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
