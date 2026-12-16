import { describe, expect, it } from 'vitest';
import { dashboardRemoteBaseUrl, parseRemoteProxyPath } from '../../src/coc/remote-proxy';

const endpoint = 'http://127.0.0.1:4001';
const route = `/remote/${encodeURIComponent(endpoint)}`;

describe('dashboard remote relay routes', () => {
    it.each(['http://localhost:4000', 'http://127.0.0.1:4000', 'http://[::1]:4000'])('keeps loopback viewers direct: %s', origin => {
        expect(dashboardRemoteBaseUrl(endpoint, origin)).toBe(endpoint);
    });

    it.each(['http://100.64.0.2:4000', 'http://192.168.1.2:4000', 'https://dashboard.example'])('uses the page origin for off-machine viewers: %s', origin => {
        const base = dashboardRemoteBaseUrl(endpoint, origin);
        expect(base).toBe(`${origin}${route}`);
        expect(dashboardRemoteBaseUrl(base, origin)).toBe(base);
        expect(parseRemoteProxyPath(`${route}/rpc/coc.v1.EventService/Watch`)).toEqual({ endpoint, path: '/rpc/coc.v1.EventService/Watch' });
    });

    it('preserves a raw-byte read query', () => {
        expect(parseRemoteProxyPath(`${route}/api/raw?root=artifact&id=workspace&name=a`))
            .toEqual({ endpoint, path: '/api/raw?root=artifact&id=workspace&name=a' });
    });

    it.each([
        '/remote/%/api/health', '/remote/http%3A%2F%2Fuser%3Asecret%40host/api/health',
        '/remote/file%3A%2F%2F%2Ftmp/api/health',
        `${route}/remote/other/api/health`, `${route}/mcp`,
        `${route}/api/../rpc/coc.v1.ServerService/CreateDevice`,
        `${route}/api/%2e%2e/rpc/coc.v1.ServerService/CreateDevice`,
        `${route}/api/%5c..%5crpc`, `${route}/rpc/coc.v1.ServerService/ListDevices/extra`,
    ])('rejects invalid or authority-changing paths: %s', path => {
        expect(parseRemoteProxyPath(path)).toBeUndefined();
    });
});
