/**
 * Which phones get in on each of the Rust front's phone ports: refused and
 * allowed requests, with every kind of credential, get the answers of the
 * snapshot. The home folder is a temporary one: the real
 * authorized_keys is never touched. Runs with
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
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';
import { tailnetAddress } from './tailnet';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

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
        req.on('error', reject);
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

/** All of a refusal, and that an allowed request got through. */
const shown = ({ status, type = 'no type', body }: Answer) => [status, type, ...(status === 200 && !body.includes('permission_denied') ? [] : [JSON.stringify(body)])].join(' ');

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

describe.skipIf(why !== undefined)(`Rust front phone ports${why ? ` [skipped: ${why}]` : ''}`, () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-phone-ports-'));
    const dataDir = path.join(home, 'data');
    let front: RustFront;
    let throughTunnel: (what: string) => Answer;
    const client = () => createCocClient(ServerService, createCocTransport({ baseUrl: front.url }));
    const publicPort = () => Number(new URL(front.url).port);
    const tunnelPort = () => (JSON.parse(fs.readFileSync(path.join(dataDir, 'tunnel-phone.json'), 'utf8')) as { port: number }).port;

    const start = async (host = '127.0.0.1') => {
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(path.join(dataDir, 'config.yaml'), 'skills:\n  autoUpdate: false\n  defaultSkills: []\n');
        fs.writeFileSync(path.join(dataDir, 'devices.json'), devices([
            ['dev-tunnel', 'tunnel'], ['dev-ssh', 'ssh'], ...(tailnetAddress ? [['dev-tailscale', 'tailscale'] as [string, string]] : []),
        ]));
        front = await startRustFront(host, { HOME: home, USERPROFILE: home }, false, dataDir);
    };
    beforeAll(() => start());
    afterAll(async () => {
        await front?.close();
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    /** Every request with every credential on one port. Answers who got which answer, and what each request got. */
    const askAll = async (host: string, port: number) => {
        const got = new Map<string, Answer>();
        const log: Record<string, Record<string, string[]>> = {};
        for (const [who, device] of CREDENTIALS) {
            for (const request of TARGETS) {
                for (const socket of [false, true]) {
                    const answer = await ask(host, port, { ...request, device }, socket);
                    const what = `${socket ? 'WebSocket ' : ''}${request.target}`;
                    ((log[`${what}${request.headers?.connection ? ' without its mark' : ''}`] ??= {})[shown(answer)] ??= []).push(who);
                    got.set(`${who}: ${what}`, answer);
                }
            }
        }
        return { log, got: (what: string) => got.get(what)! };
    };

    const pairOverSsh = () => client().createPairing({ mode: PairingMode.SSH, sshHost: 'box' })
        .then(({ pairingId, qrText }) => ({ pairingId, payload: decodePairingQr(qrText) }));
    const pairingPort = ({ connection }: PairingPayload) => connection.case === 'ssh' ? connection.value.pairingPort : 0;

    it('lets phones in through the Dev Tunnel port', async () => {
        const { log, got } = await askAll('127.0.0.1', tunnelPort());
        expect(log).toMatchSnapshot();
        throughTunnel = got;
        expect(got('nobody: /').status).toBe(401);
        expect(got('a tunnel phone: /').status).toBe(200);
        expect(got('a tunnel phone: WebSocket /').status).not.toBe(401);
        expect(got('a Tailscale phone: /').status).toBe(401);
        expect(got(`a tunnel phone: ${SERVICE}/ListDevices`).status).toBe(403);
        expect(got('nobody: /%').status).toBe(400);
        expect(got(`a tunnel phone: ${SERVICE}/BatchReads`).body).toContain('permission_denied');
        const read = '{"method":"coc.v1.ServerService/BatchReads","request":{"reads":[{"method":"coc.v1.ServerService/ListDevices","requestJson":"{}"}]}}';
        expect(await overSocket(tunnelPort(), TUNNEL, read)).toContain('permission_denied');
    });

    it('lets only a pairing through the pairing port, and closes it', async () => {
        const { pairingId, payload } = await pairOverSsh();
        const port = pairingPort(payload);
        const { log, got } = await askAll('127.0.0.1', port);
        expect(log).toMatchSnapshot();
        expect(got('nobody: /').status).toBe(403);
        expect(got(`nobody: ${SERVICE}/CreateDevice`).status).not.toBe(200);

        await client().deletePairing({ pairingId });
        const connects = () => new Promise<boolean>(resolve => {
            const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); }).on('error', () => resolve(false));
        });
        await expect.poll(connects, { timeout: 5_000 }).toBe(false);
    });

    it('pairs a phone over SSH and closes the port behind it', async () => {
        const { x } = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }) as { x: string };
        const part = (bytes: Buffer) => { const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length); return Buffer.concat([length, bytes]); };
        const publicKey = `ssh-ed25519 ${Buffer.concat([part(Buffer.from('ssh-ed25519')), part(Buffer.from(x, 'base64url'))]).toString('base64')}`;
        const { payload } = await pairOverSsh();
        const port = pairingPort(payload);
        const door = createCocClient(ServerService, createCocTransport({ baseUrl: `http://127.0.0.1:${port}` }));
        await expect(door.createDevice({ pairingSecret: 'wrong', name: 'iPhone', publicKey })).rejects.toMatchObject({ code: Code.PermissionDenied });
        const { device } = await door.createDevice({ pairingSecret: payload.pairingSecret, name: 'iPhone', publicKey });
        expect((await client().listDevices({})).devices.map(({ id }) => id)).toContain(device!.id);
        await expect.poll(() => fetch(`http://127.0.0.1:${port}/`).then(() => 'open', () => 'closed'), { timeout: 5_000 }).toBe('closed');
    });

    it('cuts a removed phone off at once', async () => {
        expect((await ask('127.0.0.1', tunnelPort(), { target: '/', device: TUNNEL })).status).toBe(200);
        await client().deleteDevice({ id: 'dev-tunnel' });
        expect((await ask('127.0.0.1', tunnelPort(), { target: '/', device: TUNNEL })).status).toBe(401);
    });

    /**
     * The tailnet lets its own phones in where the Dev Tunnel port lets in those of the tunnel.
     * Only over the tunnel may a phone renew its access without its credential.
     */
    const expectLikeTunnel = async () => {
        const { got } = await askAll(tailnetAddress!, publicPort());
        for (const [who, there] of [['nobody', 'nobody'], ['a Tailscale phone', 'a tunnel phone'], ['a tunnel phone', 'a Tailscale phone'], ['an unknown phone', 'an unknown phone']]) {
            for (const { target } of TARGETS) {
                if (target.endsWith('/RenewTunnelAccess')) {continue;}
                for (const what of [target, `WebSocket ${target}`]) {expect(shown(got(`${who}: ${what}`)), `${who}: ${what}`).toBe(shown(throughTunnel(`${there}: ${what}`)));}
            }
        }
        expect(got(`nobody: ${SERVICE}/RenewTunnelAccess`).status).toBe(401);
    };

    it.skipIf(!tailnetAddress)('lets phones in through the tailnet port', async () => {
        await expectLikeTunnel();
        const { connection } = decodePairingQr((await client().createPairing({ mode: PairingMode.TAILSCALE })).qrText);
        expect(connection.value).toMatchObject({ url: `http://${tailnetAddress}:${publicPort()}` });
    });

    it.skipIf(!tailnetAddress)('checks tailnet clients on a public port open to every address', async () => {
        await front.kill();
        await start('0.0.0.0');
        await expectLikeTunnel();
        expect((await ask('127.0.0.1', publicPort(), { target: '/' })).status).toBe(200);
    });
});
