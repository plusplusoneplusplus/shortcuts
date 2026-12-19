/**
 * The Rust front tells the Node server who its clients are (src/server/front.ts).
 * Behind it every request reaches Node from loopback, so a client on another
 * address must still not pass Node's loopback-only checks. Runs with
 * COC_CONFORMANCE_TARGET=rust-front (CI: coc-serve-smoke) and needs a machine
 * address other than loopback to connect from.
 */
import * as http from 'http';
import * as os from 'os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCocClient, createCocTransport, ServerService } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

function nonLoopbackIpv4(): string | undefined {
    return Object.values(os.networkInterfaces()).flat()
        .find(info => info && info.family === 'IPv4' && !info.internal)?.address;
}

/** POST /mcp from `address`, claiming a loopback Host; answers the status. */
function postMcp(address: string, port: number, headers: Record<string, string> = {}): Promise<number> {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
        const req = http.request({
            host: address, port, path: '/mcp', method: 'POST',
            headers: {
                host: `127.0.0.1:${port}`, 'content-type': 'application/json',
                accept: 'application/json, text/event-stream', ...headers,
            },
        }, res => { res.resume(); resolve(res.statusCode ?? 0); });
        req.on('error', reject);
        req.end(body);
    });
}

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front'
    : rustFrontUnavailable() ?? (nonLoopbackIpv4() ? undefined : 'this machine has no non-loopback IPv4 address');

describe.skipIf(why !== undefined)(`Rust front clients${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let port: number;
    const remote = nonLoopbackIpv4()!;
    beforeAll(async () => {
        front = await startRustFront('0.0.0.0');
        port = Number(new URL(front.url).port);
    }, 90_000);
    afterAll(async () => { await front?.close(); });

    it('keeps the MCP endpoint loopback-only for clients on other addresses', async () => {
        expect(await postMcp('127.0.0.1', port)).not.toBe(403);
        expect(await postMcp(remote, port)).toBe(403);
    });

    it('ignores a client that claims to be the front', async () => {
        const forged = { 'x-coc-front': 'guess', 'x-forwarded-for': '127.0.0.1' };
        expect(await postMcp(remote, port, forged)).toBe(403);
    });

    it('reports the front\'s address as the bind address', async () => {
        const client = createCocClient(ServerService, createCocTransport({ baseUrl: `http://${remote}:${port}` }));
        const { server } = await client.getServer({});
        expect(server!.bindAddress).toBe('0.0.0.0');
    });
});
