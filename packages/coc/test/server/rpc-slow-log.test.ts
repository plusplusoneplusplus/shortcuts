import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler, SLOW_RPC_MS } from '../../src/server/rpc/rpc-handler';
import { registerServerService } from '../../src/server/rpc/server-service';
import * as serverLogger from '../../src/server/logging/server-logger';

describe('slow RPC log', () => {
    let server: http.Server | undefined;
    afterEach(async () => {
        vi.restoreAllMocks();
        await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
        server = undefined;
    });

    it('logs a unary call that takes the slow threshold or more, like slow REST requests', async () => {
        const warn = vi.fn();
        vi.spyOn(serverLogger, 'getServerLogger').mockReturnValue({ warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() } as unknown as ReturnType<typeof serverLogger.getServerLogger>);
        let delay = 0;
        const handleRpc = createRpcHandler(router => registerServerService(router, {
            getName: () => 'devbox', version: '1', identity: 'id', startedAt: new Date(),
            chatCount: async () => { await new Promise(resolve => setTimeout(resolve, delay)); return 1; },
        }));
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) {res.writeHead(404).end();} });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
        const client = createCocClient(ServerService, createCocTransport({ baseUrl: `http://127.0.0.1:${(server!.address() as AddressInfo).port}` }));

        await client.getServer({});
        await new Promise(resolve => setImmediate(resolve));
        expect(warn).not.toHaveBeenCalled();

        delay = SLOW_RPC_MS + 50;
        await client.getServer({});
        await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
        const [fields, message] = warn.mock.calls[0];
        expect(message).toBe('slow request');
        expect(fields).toMatchObject({ method: 'POST', path: '/rpc/coc.v1.ServerService/GetServer', status: 200 });
        expect(fields.durationMs).toBeGreaterThanOrEqual(SLOW_RPC_MS);
    });
});
