import { describe, it, expect, vi } from 'vitest';
import type * as http from 'http';
import type { Route } from '../../../src/server/types';
import { registerUsageLimitRetryRoutes } from '../../../src/server/agent-providers/usage-limit-retry-routes';

function fakeRes() {
    const res = { statusCode: 0, body: '', writeHead: vi.fn((code: number) => { res.statusCode = code; }), end: vi.fn((b?: string | Buffer) => { res.body = String(b ?? ''); }) };
    return res;
}

async function call(routes: Route[], method: string, url: string) {
    const route = routes.find(r => r.method === method && r.pattern instanceof RegExp && r.pattern.test(url))!;
    const res = fakeRes();
    const match = url.match(route.pattern as RegExp);
    await route.handler({ url, headers: {} } as http.IncomingMessage, res as unknown as http.ServerResponse, match ?? undefined);
    return { status: res.statusCode, body: JSON.parse(res.body) };
}

describe('usage-limit retry routes', () => {
    it('forwards cancel with the decoded process id; retry-now is RPC only', async () => {
        const routes: Route[] = [];
        const service = { cancel: vi.fn(async () => false) };
        registerUsageLimitRetryRoutes(routes, service);

        expect(routes.some(r => r.pattern instanceof RegExp && r.pattern.test('/api/processes/p1/usage-limit-retry/now'))).toBe(false);

        const cancelled = await call(routes, 'DELETE', '/api/processes/p1/usage-limit-retry');
        expect(cancelled.status).toBe(404);
        expect(service.cancel).toHaveBeenCalledWith('p1');
    });
});
