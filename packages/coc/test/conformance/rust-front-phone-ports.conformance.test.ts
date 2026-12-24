/**
 * Which phones get in, asked of Node's phone ports and gate and of the Rust
 * front's (COC_STORE_OWNER_PHONE_PORTS=server): the same requests, refused and
 * allowed ones, must get the same answers on each port. The home folder is a
 * temporary one: the real authorized_keys is never touched. Runs with
 * COC_CONFORMANCE_TARGET=rust-front. The Tailscale part listens on this
 * machine's tailnet address, so it also needs COC_CONFORMANCE_TAILNET=1.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { PairingMode, ServerService, createCocClient, createCocTransport, decodePairingQr, type PairingPayload } from '@plusplusoneplusplus/coc-api';
import { findTailscaleAddress } from '../../src/server/tailnet-listener';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();
const tailnetAddress = process.env.COC_CONFORMANCE_TAILNET === '1' ? findTailscaleAddress() : undefined;

const SECRET = 'secret';
const TUNNEL = 'dev-tunnel secret';
const TAILSCALE = 'dev-tailscale secret';
const SERVICE = '/rpc/coc.v1.ServerService';
const RELAY = `/remote/${encodeURIComponent('http://127.0.0.1:4001')}`;

interface Ask { target: string; device?: string | string[]; method?: string; body?: string; headers?: http.OutgoingHttpHeaders }
interface Answer { status: number; type?: string; body: string }

/** One request with its target as written. */
function ask(host: string, port: number, { target, device, method = 'GET', body = '', headers }: Ask, socket = false): Promise<Answer> {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host, port, path: target, method: socket ? 'GET' : method, agent: false,
            headers: {
                ...(device ? { 'X-Coc-Device': device } : {}),
                ...(socket ? { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' }
                    : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
                ...headers,
            },
        }, res => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, type: res.headers['content-type'], body: Buffer.concat(chunks).toString() }));
        });
        req.on('upgrade', (res, stream) => { stream.destroy(); resolve({ status: res.statusCode ?? 0, body: '' }); });
        // Node hangs up on a WebSocket that nothing serves; coc-server says 502 for it, as on its public port.
        req.on('error', (error: NodeJS.ErrnoException) => socket && error.code === 'ECONNRESET' ? resolve({ status: 502, body: '' }) : reject(error));
        req.end(socket ? '' : body);
    });
}

const devices = (list: ReadonlyArray<[string, string]>) => JSON.stringify({
    devices: list.map(([id, mode]) => ({
        id, name: id, mode, pairedAt: '2026-12-24T00:00:00.000Z', lastSeenAt: '2026-12-24T00:00:00.000Z',
        secretHash: crypto.createHash('sha256').update(SECRET).digest('hex'),
    })),
});

/** Every way in, and what a phone, somebody else's phone and nobody get there. */
const CREDENTIALS: Array<[string, string | string[] | undefined]> = [
    ['nobody', undefined], ['a tunnel phone', TUNNEL], ['a Tailscale phone', TAILSCALE],
    ['a wrong secret', 'dev-tunnel wrong'], ['an unknown phone', 'dev-none secret'], ['an id alone', 'dev-tunnel'],
    ['an SSH phone', 'dev-ssh secret'], ['more after it', `${TUNNEL} more`], ['two credentials', [TUNNEL, TAILSCALE]],
];
const TARGETS: Ask[] = [
    { target: '/' }, { target: '/api/health' }, { target: '/api/health?x=/rpc/coc.v1.ServerService/CreateDevice' }, { target: '/nothing/here' },
    ...['GetServer', 'CreateDevice', 'RenewTunnelAccess', 'ListDevices', 'CreatePairing', 'DeletePairing', 'DeleteDevice'].flatMap(name => [
        // Not a request: ten wrong pairing codes a minute would shut pairing for a while.
        { target: `${SERVICE}/${name}`, method: 'POST', body: name === 'GetServer' ? '{}' : '[' },
        { target: `${RELAY}${SERVICE}/${name}`, method: 'POST', body: '{}' },
    ]),
    // Other spellings of a call that phones may not make.
    ...['/rpc//coc.v1.ServerService/ListDevices', '/rpc/coc.v1.ServerService/%4cistDevices', '/rpc/./coc.v1.ServerService/ListDevices',
        '/rpc/x/../coc.v1.ServerService/ListDevices', '/RPC/COC.V1.SERVERSERVICE/LISTDEVICES', '/rpc%2fcoc.v1.ServerService%2fListDevices',
        '/rpc/coc.v1.ServerService/ListDevices/', '/rpc/coc.v1.ServerService/ListDevices?x', '//rpc/coc.v1.ServerService/ListDevices',
        '/rpc/coc.v1.ServerService/CreateDevice/', '/rpc/coc.v1.ServerService/CreateDevice?x', '/rpc/coc.v1.ServerService/createdevice',
    ].map(target => ({ target, method: 'POST', body: '[' })),
    { target: `${RELAY}/api/health` }, { target: `${RELAY}/api/x?y=/CreateDevice` }, { target: `${RELAY}/api/%5c..%5crpc` },
    { target: '/remote/' }, { target: '/remote/http%3A%2F%2Fother%3A1/ws' }, { target: '/remote/http%3A%2F%2Fu%3Ap%40other%3A1/api/health' },
    // A read of the phones inside another call; the phone still counts as one when it says to drop its mark.
    ...[undefined, { connection: 'close, X-Coc-Device' }].map(headers => ({
        target: `${SERVICE}/BatchReads`, method: 'POST', headers: { ...headers, 'content-type': 'application/connect+json' },
        body: envelope('{"reads":[{"method":"coc.v1.ServerService/ListDevices","requestJson":"{}"}]}'),
    })),
    { target: '/%' }, { target: '/%zz' }, { target: '/%ff' }, { target: '/a%00b' },
];

/** A message of a Connect stream. Its length is below 128, so the text keeps its bytes. */
function envelope(json: string): string {
    return `\0\0\0\0${String.fromCharCode(json.length)}${json}`;
}

/** What must be equal: all of a refusal, and that an allowed request got through. */
const shown = ({ status, type, body }: Answer) => status === 502 ? { status } : status === 200 && !body.includes('permission_denied') ? { status, type } : { status, type, body };

/** Who answers what the gate lets in. */
const ANSWERS: Array<[string, Record<string, string>]> = [
    ['Node', {}],
    ['coc-server', {
        COC_STORE_OWNER_PAIRINGS: 'server', COC_STORE_OWNER_SETTINGS: 'server', COC_STORE_OWNER_WEB_PAGES: 'server',
        COC_SERVICE_OWNER_SERVER_SERVICE: 'server', COC_SERVICE_OWNER_EVENT_SERVICE: 'server',
    }],
];

/** The end of a call over the dashboard's WebSocket. */
function overSocket(port: number, device: string, call: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/rpc`, { headers: { 'X-Coc-Device': device } });
        const sent: string[] = [];
        ws.on('open', () => ws.send(call));
        ws.on('message', data => { sent.push(String(data)); });
        ws.on('close', () => resolve(sent.join('\n')));
        ws.on('error', reject);
    });
}

describe.skipIf(why !== undefined).each(ANSWERS)(`Rust front phone ports, answered by %s${why ? ` [skipped: ${why}]` : ''}`, (_, owners) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-phone-ports-'));
    const fronts = {} as Record<'node' | 'rust', RustFront>;
    const each = async <T>(run: (front: RustFront, name: string) => Promise<T>) => [await run(fronts.node, 'node'), await run(fronts.rust, 'rust')] as const;
    const folder = (name: string) => path.join(home, name, 'data');
    const client = (front: RustFront) => createCocClient(ServerService, createCocTransport({ baseUrl: front.url }));
    const publicPort = (front: RustFront) => Number(new URL(front.url).port);

    const start = async (name: 'node' | 'rust', host = '127.0.0.1') => {
        fs.mkdirSync(folder(name), { recursive: true });
        fs.writeFileSync(path.join(folder(name), 'config.yaml'), 'skills:\n  autoUpdate: false\n  defaultSkills: []\n');
        fs.writeFileSync(path.join(folder(name), 'devices.json'), devices([
            ['dev-tunnel', 'tunnel'], ['dev-ssh', 'ssh'], ...(tailnetAddress ? [['dev-tailscale', 'tailscale'] as [string, string]] : []),
        ]));
        const own = path.join(home, name);
        return startRustFront(host, {
            HOME: own, USERPROFILE: own, COC_STORE_OWNER_PHONE_PORTS: name === 'rust' ? 'server' : 'node', ...(name === 'rust' ? owners : {}),
        }, false, folder(name));
    };
    beforeAll(async () => { fronts.node = await start('node'); fronts.rust = await start('rust'); });
    afterAll(async () => {
        await Promise.all(Object.values(fronts).map(front => front.close()));
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    /** The same requests on the same port of both servers. Answers what each request got, by who asked. */
    const compare = async (host: string, [node, rust]: readonly [number, number]) => {
        const got = new Map<string, Answer>();
        for (const [who, device] of CREDENTIALS) {
            for (const request of TARGETS) {
                for (const socket of [false, true]) {
                    const [expected, ours] = await Promise.all([node, rust].map(port => ask(host, port, { ...request, device }, socket)));
                    const what = `${who}: ${socket ? 'WebSocket ' : ''}${request.target}`;
                    // Node's own refusal of an upgrade has no type either.
                    expect(shown(ours), what).toEqual(shown(expected));
                    got.set(what, ours);
                }
            }
        }
        return (what: string) => got.get(what)!;
    };

    const pairOverSsh = (front: RustFront) => client(front).createPairing({ mode: PairingMode.SSH, sshHost: 'box' })
        .then(({ pairingId, qrText }) => ({ pairingId, payload: decodePairingQr(qrText) }));
    const pairingPort = ({ connection }: PairingPayload) => connection.case === 'ssh' ? connection.value.pairingPort : 0;

    it('lets the same requests through the Dev Tunnel port', async () => {
        const saved = (name: string) => (JSON.parse(fs.readFileSync(path.join(folder(name), 'tunnel-phone.json'), 'utf8')) as { port: number }).port;
        const got = await compare('127.0.0.1', [saved('node'), saved('rust')]);
        expect(got('nobody: /').status).toBe(401);
        expect(got('a tunnel phone: /').status).toBe(200);
        expect(got('a tunnel phone: WebSocket /').status).not.toBe(401);
        expect(got('a Tailscale phone: /').status).toBe(401);
        expect(got(`a tunnel phone: ${SERVICE}/ListDevices`).status).toBe(403);
        expect(got('nobody: /%').status).toBe(400);
        expect(got(`a tunnel phone: ${SERVICE}/BatchReads`).body).toContain('permission_denied');
        const read = '{"method":"coc.v1.ServerService/BatchReads","request":{"reads":[{"method":"coc.v1.ServerService/ListDevices","requestJson":"{}"}]}}';
        const [node, rust] = await each((_front, name) => overSocket(saved(name), TUNNEL, read));
        expect(rust).toBe(node);
        expect(rust).toContain('permission_denied');
    });

    it('lets the same requests through the pairing port, and closes it alike', async () => {
        const open = await each(pairOverSsh);
        const ports = [pairingPort(open[0].payload), pairingPort(open[1].payload)] as const;
        const got = await compare('127.0.0.1', ports);
        expect(got('nobody: /').status).toBe(403);
        expect(got(`nobody: ${SERVICE}/CreateDevice`).status).not.toBe(200);

        await each(async (front, name) => {
            const { pairingId } = open[name === 'node' ? 0 : 1];
            await client(front).deletePairing({ pairingId });
        });
        for (const port of ports) {
            const connects = () => new Promise<boolean>(resolve => {
                const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); }).on('error', () => resolve(false));
            });
            await expect.poll(connects, { timeout: 5_000 }).toBe(false);
        }
    });

    it('pairs a phone over SSH and closes the port behind it', async () => {
        const { x } = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }) as { x: string };
        const part = (bytes: Buffer) => { const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length); return Buffer.concat([length, bytes]); };
        const publicKey = `ssh-ed25519 ${Buffer.concat([part(Buffer.from('ssh-ed25519')), part(Buffer.from(x, 'base64url'))]).toString('base64')}`;
        await each(async front => {
            const { payload } = await pairOverSsh(front);
            const port = pairingPort(payload);
            const door = createCocClient(ServerService, createCocTransport({ baseUrl: `http://127.0.0.1:${port}` }));
            await expect(door.createDevice({ pairingSecret: 'wrong', name: 'iPhone', publicKey })).rejects.toMatchObject({ code: Code.PermissionDenied });
            const { device } = await door.createDevice({ pairingSecret: payload.pairingSecret, name: 'iPhone', publicKey });
            expect((await client(front).listDevices({})).devices.map(({ id }) => id)).toContain(device!.id);
            await expect.poll(() => fetch(`http://127.0.0.1:${port}/`).then(() => 'open', () => 'closed'), { timeout: 5_000 }).toBe('closed');
        });
    });

    it('cuts a removed phone off at once', async () => {
        await each(async (front, name) => {
            const { port } = JSON.parse(fs.readFileSync(path.join(folder(name), 'tunnel-phone.json'), 'utf8')) as { port: number };
            expect((await ask('127.0.0.1', port, { target: '/', device: TUNNEL })).status).toBe(200);
            await client(front).deleteDevice({ id: 'dev-tunnel' });
            expect((await ask('127.0.0.1', port, { target: '/', device: TUNNEL })).status).toBe(401);
        });
    });

    it.skipIf(!tailnetAddress)('lets the same requests through the tailnet port', async () => {
        const got = await compare(tailnetAddress!, [publicPort(fronts.node), publicPort(fronts.rust)]);
        expect(got('nobody: /').status).toBe(401);
        expect(got('a Tailscale phone: /').status).toBe(200);
        expect(got('a tunnel phone: /').status).toBe(401);
        const [node, rust] = await each(async front => decodePairingQr((await client(front).createPairing({ mode: PairingMode.TAILSCALE })).qrText).connection);
        for (const [connection, front] of [[node, fronts.node], [rust, fronts.rust]] as const) {
            expect(connection.value).toMatchObject({ url: `http://${tailnetAddress}:${publicPort(front)}` });
        }
    });

    it.skipIf(!tailnetAddress)('checks tailnet clients on a public port open to every address', async () => {
        await Promise.all(Object.values(fronts).map(front => front.close()));
        fronts.node = await start('node', '0.0.0.0');
        fronts.rust = await start('rust', '0.0.0.0');
        const got = await compare(tailnetAddress!, [publicPort(fronts.node), publicPort(fronts.rust)]);
        expect(got('nobody: /').status).toBe(401);
        expect(got('a Tailscale phone: /').status).toBe(200);
        expect((await ask('127.0.0.1', publicPort(fronts.rust), { target: '/' })).status).toBe(200);
    });
});
