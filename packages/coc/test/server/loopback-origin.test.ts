/**
 * Loopback Cross-Origin Policy Tests (AC-02)
 *
 * The dashboard SPA is served from one localhost origin but talks directly to a
 * forwarded remote CoC server at `http://127.0.0.1:{localPort}` — a different
 * origin (differs by port). That target server must therefore allow cross-origin
 * REST from loopback/localhost origins ONLY, and must NEVER use a
 * wildcard `*` or reflect a non-loopback origin.
 *
 * coc-server decides for WebSockets (`configured_websocket_origins` in its proxy.rs).
 */

import { describe, it, expect } from 'vitest';
import { isLoopbackOrigin } from '../../src/server/shared/cors';
// ============================================================================
// isLoopbackOrigin predicate
// ============================================================================

describe('isLoopbackOrigin', () => {
    const allowed = [
        'http://127.0.0.1:4000',
        'http://127.0.0.1',
        'http://localhost:5000',
        'http://localhost',
        'https://localhost:5000',
        'https://127.0.0.1:4000',
        'http://[::1]:4000',
        'https://[::1]',
    ];
    for (const origin of allowed) {
        it(`allows loopback origin ${origin}`, () => {
            expect(isLoopbackOrigin(origin)).toBe(true);
        });
    }

    const rejected = [
        'http://evil.com',
        'https://evil.com',
        'http://192.168.1.10',
        'http://192.168.1.10:4000',
        'http://10.0.0.5:4000',
        'http://attacker.localhost.evil.com',
        'http://localhost.evil.com',
        'http://notlocalhost',
        'http://remote.devtunnels.ms',
        'https://remote.devtunnels.ms',
        // Non-http(s) schemes are rejected even on loopback hosts.
        'ws://127.0.0.1:4000',
        'file://localhost/etc/passwd',
        // Malformed / empty values.
        'not a url',
        '',
    ];
    for (const origin of rejected) {
        it(`rejects non-loopback origin ${JSON.stringify(origin)}`, () => {
            expect(isLoopbackOrigin(origin)).toBe(false);
        });
    }

    it('rejects undefined / null', () => {
        expect(isLoopbackOrigin(undefined)).toBe(false);
        expect(isLoopbackOrigin(null)).toBe(false);
    });
});
