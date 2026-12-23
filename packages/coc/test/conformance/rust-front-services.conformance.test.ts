/**
 * Methods the Rust front answers itself when their service is switched to it
 * (COC_SERVICE_OWNER_<SERVICE>=server, see packages/coc-native/rust/server
 * src/services.rs) must answer byte for byte like the Node server. Two fronts
 * get the same raw HTTP requests: one with every service left to Node (so the
 * answer is Node's, through the same proxy) and one with the switch on.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toBinary, create } from '@bufbuild/protobuf';
import { CheckClaudeProxyRequestSchema } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

const CHECK = '/rpc/coc.v1.SettingService/CheckClaudeProxy';
/** Headers whose values must match; Date and connection headers may not. */
const COMPARED = [
    'content-type', 'cache-control', 'vary',
    'access-control-allow-origin', 'access-control-allow-credentials',
    'access-control-allow-methods', 'access-control-allow-headers',
];

interface Answer { status: number; headers: Record<string, string | undefined>; body: string }

function post(baseUrl: string, path: string, headers: Record<string, string>, body: Buffer | string): Promise<Answer> {
    const url = new URL(path, baseUrl);
    return new Promise((resolve, reject) => {
        const req = http.request(url, { method: 'POST', headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) } }, res => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolve({
                status: res.statusCode ?? 0,
                headers: Object.fromEntries(COMPARED.map(name => [name, res.headers[name] as string | undefined])),
                body: Buffer.concat(chunks).toString('base64'),
            }));
        });
        req.on('error', reject);
        req.end(body);
    });
}

/** A stand-in Claude proxy: /health answers 200, /moved/health 302, /broken/health 500. */
async function fakeProxy(): Promise<{ url: string; close(): Promise<void> }> {
    const server = http.createServer((req, res) => {
        if (req.url === '/health') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{"ok":true}');
        } else if (req.url === '/moved/health') {
            res.writeHead(302, { location: '/health' });
            res.end();
        } else {
            res.writeHead(500);
            res.end('no');
        }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, close: () => new Promise(resolve => server.close(() => resolve())) };
}

describe.skipIf(why !== undefined)(`Rust front services${why ? ` [skipped: ${why}]` : ''}`, () => {
    let node: RustFront;
    let rust: RustFront;
    let proxy: Awaited<ReturnType<typeof fakeProxy>>;
    beforeAll(async () => {
        [node, rust, proxy] = await Promise.all([
            startRustFront('127.0.0.1', { COC_SERVICE_OWNER_SETTING_SERVICE: 'node' }),
            startRustFront('127.0.0.1', { COC_SERVICE_OWNER_SETTING_SERVICE: 'server' }),
            fakeProxy(),
        ]);
    }, 120_000);
    afterAll(async () => {
        await Promise.all([node?.close(), rust?.close(), proxy?.close()]);
    });

    const json = { 'content-type': 'application/json' };
    const binary = { 'content-type': 'application/proto' };
    const proto = (baseUrl: string) => Buffer.from(toBinary(CheckClaudeProxyRequestSchema, create(CheckClaudeProxyRequestSchema, { baseUrl })));
    const cases = (): Array<[string, Record<string, string>, Buffer | string]> => [
        ['no address', json, '{}'],
        ['null address', json, '{"baseUrl":null}'],
        ['refused scheme', json, '{"baseUrl":"ftp://example.com"}'],
        ['http off this machine', json, '{"baseUrl":"http://example.com"}'],
        ['proto name', json, `{"base_url":"${proxy.url}","unknown":1}`],
        ['healthy proxy', json, `{"baseUrl":"${proxy.url}"}`],
        ['trailing slashes', json, `{"baseUrl":"${proxy.url}//"}`],
        ['redirect', json, `{"baseUrl":"${proxy.url}/moved"}`],
        ['server error', json, `{"baseUrl":"${proxy.url}/broken"}`],
        ['nothing listening', json, '{"baseUrl":"http://127.0.0.1:1"}'],
        ['port out of range', json, '{"baseUrl":"https://localhost:99999"}'],
        ['charset', { 'content-type': 'application/json; charset=utf-8' }, '{}'],
        ['loopback origin', { ...json, origin: 'http://localhost:4000' }, '{}'],
        ['other origin', { ...json, origin: 'http://192.0.2.1:4000' }, '{}'],
        ['wrong field type', json, '{"baseUrl":5}'],
        ['not an object', json, '[]'],
        ['not JSON', json, 'nope'],
        ['proto empty', binary, Buffer.alloc(0)],
        ['proto healthy', binary, proto(proxy.url)],
        ['proto refused', binary, proto('http://example.com')],
        ['proto undecodable', binary, Buffer.from([0x0a, 0x02, 0xff, 0xfe])],
    ];

    it('answers CheckClaudeProxy like the Node server', async () => {
        for (const [name, headers, body] of cases()) {
            const [fromNode, fromRust] = await Promise.all([post(node.url, CHECK, headers, body), post(rust.url, CHECK, headers, body)]);
            expect({ name, ...fromRust }).toEqual({ name, ...fromNode });
        }
    }, 60_000);
});
