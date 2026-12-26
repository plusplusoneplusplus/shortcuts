/**
 * Connect wire protocol: what any CoC server must do at the HTTP level so
 * that the dashboard (connect-web) and the iOS app (connect-swift) can talk
 * to it. See test/conformance/targets.ts for how to aim this at another server.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { conformanceTargets, type ConformanceTarget } from './targets';
import { itUnlessGap } from './helpers';

const RPC = '/rpc/coc.v1.ServerService/GetServer';

describe.each(conformanceTargets())('Connect protocol ($name)', (factory) => {
    let t: ConformanceTarget;
    const onServer = itUnlessGap(factory, 'serverPage');
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    const post = (pathname: string, body: string, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
        fetch(`${t.baseUrl}${pathname}`, { method: 'POST', headers, body });

    onServer('serves unary calls as JSON over POST under /rpc', async () => {
        const res = await post(RPC, '{}');
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toMatch(/^application\/json/);
        const body = await res.json() as { server?: { identity?: string } };
        expect(body.server?.identity).toBeTruthy();
    });

    onServer('serves unary calls as binary protobuf', async () => {
        const res = await post(RPC, '', { 'content-type': 'application/proto' });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toMatch(/^application\/proto/);
    });

    it('answers an unknown method with a Connect error, not a REST page', async () => {
        const res = await post('/rpc/coc.v1.ServerService/NoSuchMethod', '{}');
        expect(res.status).toBe(404);
    });

    it('rejects malformed JSON as invalid_argument', async () => {
        const res = await post(RPC, '{not json');
        expect(res.status).toBe(400);
        const body = await res.json() as { code?: string };
        expect(body.code).toBe('invalid_argument');
    });

    onServer('accepts unknown JSON fields so older servers take newer clients', async () => {
        const res = await post(RPC, '{"someFutureField":1}');
        expect(res.status).toBe(200);
    });

    itUnlessGap(factory, 'corsLoopbackOnly')('allows Connect headers in CORS preflight from loopback origins', async () => {
        const res = await fetch(`${t.baseUrl}${RPC}`, {
            method: 'OPTIONS',
            headers: { origin: 'http://127.0.0.1:5173', 'access-control-request-method': 'POST' },
        });
        expect(res.status).toBe(204);
        expect(res.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5173');
        expect(res.headers.get('access-control-allow-headers') ?? '').toContain('Connect-Protocol-Version');
    });

    itUnlessGap(factory, 'corsLoopbackOnly')('does not reflect a non-loopback origin', async () => {
        const res = await post(RPC, '{}', { 'content-type': 'application/json', origin: 'http://evil.example' });
        expect(res.headers.get('access-control-allow-origin')).toBeNull();
    });
});
