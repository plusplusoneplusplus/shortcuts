/**
 * What a page asks of another CoC server through this one (`/remote/…`), and an address that no server has:
 * a server without Node must answer as one with it. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { RemoteServerKind, RemoteServerStatus, ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';
import { startFilesServer } from './without-node';

const why = rustFrontUnavailable();
const SOCKET = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' };

describe.skipIf(why !== undefined)(`Other servers without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    const fronts: Pick<RustFront, 'url' | 'close'>[] = [];
    const remote = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            res.writeHead(req.url === '/api/none' ? 404 : 200, { 'content-type': 'application/json', 'set-cookie': 'a=b', 'access-control-allow-origin': '*', 'x-other': 'kept' });
            res.end(req.url === '/rpc/coc.v1.ServerService/GetServer'
                ? JSON.stringify({ server: { name: 'box', version: '1.2.3', identity: 'box-1' } })
                : JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() }));
        });
    });
    const sockets = new WebSocketServer({ noServer: true });
    remote.on('upgrade', (req, socket, head) => {
        if (req.url!.startsWith('/ws?')) {sockets.handleUpgrade(req, socket, head, () => {});}
        else {socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');}
    });
    let address: string;

    beforeAll(async () => {
        await new Promise<void>(resolve => { remote.listen(0, '127.0.0.1', resolve); });
        address = `http://127.0.0.1:${(remote.address() as AddressInfo).port}`;
        fronts.push(await startRustFront(), await startFilesServer(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-relay-'))));
        for (const { url } of fronts) {
            const api = createCocClient(ServerService, createCocTransport({ baseUrl: url }));
            const { server } = await api.createRemoteServer({ kind: RemoteServerKind.URL, label: 'Box', address });
            expect(server!.status).toBe(RemoteServerStatus.ONLINE);
        }
    }, 120_000);
    afterAll(async () => {
        for (const socket of sockets.clients) {socket.terminate();}
        await Promise.all(fronts.map(front => front.close()));
        remote.closeAllConnections();
        remote.close();
    });

    /** One answer, with what differs between any two requests left out. */
    function ask(front: string, target: string, method: string, headers: http.OutgoingHttpHeaders, body: string) {
        const { hostname, port, host } = new URL(front);
        return new Promise<unknown>((resolve, reject) => {
            const own = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, value === 'own' ? `http://${host}` : value]));
            const req = http.request({ hostname, port, path: target, method, headers: own, agent: false }, res => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                    const { date: _date, connection: _connection, 'keep-alive': _alive, 'transfer-encoding': _chunked, 'content-length': _length, ...kept } = res.headers;
                    const text = Buffer.concat(chunks).toString();
                    const said = text && JSON.parse(text);
                    delete said?.headers?.connection;
                    // A refused WebSocket: only its status counts.
                    resolve(headers.upgrade ? { status: res.statusCode } : { status: res.statusCode, headers: kept, body: said });
                });
            });
            req.on('upgrade', (res, socket) => {
                socket.destroy();
                resolve({ status: res.statusCode, accept: res.headers['sec-websocket-accept'], protocol: res.headers['sec-websocket-protocol'] });
            });
            req.on('error', reject);
            req.end(body);
        });
    }
    const relay = (rest: string, to = address) => `/remote/${encodeURIComponent(to)}${rest}`;
    const json = { 'content-type': 'application/json' };

    it.each<[name: string, status: number, target: () => string, headers?: http.OutgoingHttpHeaders, body?: string]>([
        ['a call', 200, () => relay('/rpc/coc.v1.ChatService/GetChat?a=%2F&b'), { ...json, origin: 'own', cookie: 'a=b', authorization: 'Bearer x', 'x-forwarded-for': '1.2.3.4', 'x-made-up': '1' }, '{"id":"chat"}'],
        ['a plain request', 200, () => relay('/api/raw?path=a%20b')],
        ['an error of the other server', 404, () => relay('/api/none')],
        ['a WebSocket', 101, () => relay('/ws?workspace=x'), { ...SOCKET, origin: 'own' }],
        ['a WebSocket that is refused there', 502, () => relay('/ws/none'), SOCKET],
        ['another web page', 403, () => relay('/api/health'), { origin: 'https://untrusted.example' }],
        ['a WebSocket of another web page', 403, () => relay('/ws?x'), { ...SOCKET, origin: 'https://untrusted.example' }],
        ['a page of this computer at another port', 403, () => relay('/api/health'), { origin: 'http://localhost:1' }],
        ['an address that is not on the list', 404, () => relay('/api/health', 'http://127.0.0.1:1')],
        ['a listed one with a slash', 404, () => relay('/api/health', `${address}/`)],
        ['something other than the API', 400, () => relay('/mcp')],
        ['the way out of the API', 400, () => relay('/api/%2e%2e/mcp')],
        ['no address', 400, () => '/remote/'],
        ['a WebSocket here for a page elsewhere', 403, () => '/ws', { ...SOCKET, origin: 'https://untrusted.example' }],
        ['an unknown route', 404, () => '/api/none/a%20b?x=1'],
        ['an unknown method of a route', 404, () => '/api/health', json, '{}'],
        ['an unknown route for a page here', 404, () => '/api/none', { origin: 'http://localhost:1' }],
    ])('answers as with Node: %s', async (_name, status, target, headers = {}, body = '') => {
        const answers = [];
        for (const { url } of fronts) {answers.push(await ask(url, target(), body ? 'POST' : 'GET', headers, body));}
        expect(answers[1]).toEqual(answers[0]);
        expect(answers[1]).toMatchObject({ status });
    }, 30_000);
});
