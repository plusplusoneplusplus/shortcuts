import * as http from 'http';
import type { AddressInfo } from 'net';
import { describe, expect, it, vi } from 'vitest';
import { createRouter } from '../../src/server/shared/router';
import { installRequestBoundary } from '../../src/server/shared/request-boundary';
import { getServerLogger } from '../../src/server/logging/server-logger';
import { rawRequest } from './request-address-fixture';

describe('request boundary', () => {
    it('answers a failed and an invalid request, and leaves private query values out of error logs', async () => {
        const errorLog = vi.spyOn(getServerLogger(), 'error');
        const server = http.createServer(createRouter({
            routes: [
                { pattern: '/api/error', handler: () => { throw new Error('handler failure'); } },
                { pattern: '/api/fine', handler: (_req, res) => { res.end('fine'); } },
            ],
        }));
        installRequestBoundary(server);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        try {
            expect((await rawRequest(url, '/api/error?secret=private')).status).toBe(500);
            expect((await rawRequest(url, '/%ZZ?secret=private')).status).toBe(400);
            expect((await rawRequest(url, '/api/fine')).status).toBe(200);
            expect(errorLog).toHaveBeenCalledWith(expect.objectContaining({ url: '/api/error' }), 'Request handler error');
            expect(errorLog).toHaveBeenCalledWith(expect.objectContaining({ url: '/%ZZ' }), 'Request handler error');
        } finally {
            errorLog.mockRestore();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });
});
