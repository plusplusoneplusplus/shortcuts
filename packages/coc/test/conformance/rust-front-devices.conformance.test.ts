/**
 * Phone pairing kept and answered by the Rust front, with a Node server and
 * without one (COC_SERVER_WITHOUT_NODE=1), and the phones that Node paired
 * before. The home folders are temporary ones: the real authorized_keys is
 * never touched. Runs with COC_CONFORMANCE_TARGET=rust-front; its Tailscale
 * part, like that of the phones' ports, with COC_CONFORMANCE_TAILNET=1.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toJson } from '@bufbuild/protobuf';
import { Code } from '@connectrpc/connect';
import { ListDevicesResponseSchema, PairingMode, ServerService, createCocClient, createCocTransport, decodePairingQr } from '@plusplusoneplusplus/coc-api';
import { findTailscaleAddress } from '../../src/server/tailnet-listener';
import { sameServiceAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

/** Only where a test may listen on this machine's tailnet address. */
const tailnetAddress = process.env.COC_CONFORMANCE_TAILNET === '1' ? findTailscaleAddress() : undefined;

/** The phones in coc-server or in Node, whatever the defaults are. */
const phonesIn = (owner: 'server' | 'node') => ({ COC_STORE_OWNER_PAIRINGS: owner, COC_STORE_OWNER_PHONE_PORTS: owner });
/** The front answers the phones itself, with no Node server. */
const WITHOUT_NODE = { COC_SERVER_WITHOUT_NODE: '1' };

function phoneKey(): string {
    const { x } = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }) as { x: string };
    const str = (b: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
    return `ssh-ed25519 ${Buffer.concat([str(Buffer.from('ssh-ed25519')), str(Buffer.from(x, 'base64url'))]).toString('base64')}`;
}

/** A home folder with a stand-in for the signed-in `devtunnel` tool, which writes its calls to `log`. */
function tunnelTool(): { box: string; log: string; env: Record<string, string> } {
    const box = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pairing-tunnel-'));
    const log = path.join(box, 'log');
    const tool = path.join(box, '.coc', 'bin', 'devtunnel');
    const token = ['header-of-token', Buffer.from(JSON.stringify({ exp: 1_900_000_000 })).toString('base64url'), 'signature-of-token'].join('.');
    fs.mkdirSync(path.dirname(tool), { recursive: true });
    // Without a manage token, so nobody asks the real service for one of the port.
    fs.writeFileSync(tool, `#!/bin/sh
echo "$@" >> '${log}'
case "$*" in
    'port list quiet-one') test -f '${box}/port' && echo "https://abc-$(cat '${box}/port').usw2.devtunnels.ms" ;;
    'port create quiet-one -p '*) echo "$5" > '${box}/port' ;;
    'token quiet-one --scopes connect') echo 'Token: ${token}' ;;
    *) echo 'not signed in'; exit 1 ;;
esac
exit 0
`, { mode: 0o755 });
    return { box, log, env: { HOME: box, COC_DEVTUNNEL_ID: 'quiet-one', COC_DEVTUNNEL_URL: 'https://abc-1.usw2.devtunnels.ms' } };
}

describe.skipIf(why !== undefined)(`Rust front phone pairing${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pairing-home-'));
    let alone: RustFront;
    const aloneHome = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pairing-alone-'));
    const keysIn = (dir: string) => fs.readFileSync(path.join(dir, '.ssh', 'authorized_keys'), 'utf8').trim().split('\n').filter(Boolean);
    const client = (url: string, headers: Record<string, string> = {}) => createCocClient(ServerService, createCocTransport({
        baseUrl: url, fetch: (input, init) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers } }),
    }));

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { HOME: home, USERPROFILE: home, ...phonesIn('server') });
        alone = await startRustFront('127.0.0.1', { HOME: aloneHome, USERPROFILE: aloneHome, ...WITHOUT_NODE });
    });
    afterAll(async () => {
        await Promise.all([front?.close(), alone?.close()]);
        for (const dir of [home, aloneHome]) {fs.rmSync(dir, { recursive: true, force: true });}
    });
    const same = (method: string, request: object, byFront = true) => sameServiceAnswer(front.url, ServerService, method, request, byFront);

    /** The front, its home folder, and the phones it lists, which Node lists too when there is one. */
    const servers = {
        'through Node': () => ({ server: front, dir: home, list: () => same('listDevices', {}) }),
        'without Node': () => ({
            server: alone, dir: aloneHome,
            list: async () => toJson(ListDevicesResponseSchema, await client(alone.url).listDevices({})),
        }),
    };
    const ways = Object.keys(servers) as (keyof typeof servers)[];

    it.each(ways)('pairs a phone over SSH %s, lists it and deletes it', async way => {
        const { server, dir, list } = servers[way]();
        const start = await client(server.url).createPairing({ mode: PairingMode.SSH, sshHost: 'box' });
        const payload = decodePairingQr(start.qrText);
        const ssh = payload.connection.case === 'ssh' ? payload.connection.value : undefined;
        expect(ssh).toMatchObject({ host: 'box', port: 22, user: os.userInfo().username, remotePort: Number(new URL(server.url).port) });
        expect(ssh!.pairingPort).toBeGreaterThan(0);
        expect(keysIn(dir)).toEqual([expect.stringContaining(`permitopen="127.0.0.1:${ssh!.pairingPort}"`)]);

        const door = client(`http://127.0.0.1:${ssh!.pairingPort}`);
        await expect(door.listDevices({})).rejects.toMatchObject({ code: Code.PermissionDenied });
        const publicKey = phoneKey();
        const { device } = await door.createDevice({ pairingSecret: payload.pairingSecret, name: 'iPhone', publicKey });
        expect(keysIn(dir)).toEqual([expect.stringContaining(publicKey)]);
        // The last window is used up: the pairing port closes.
        await expect.poll(() => fetch(`http://127.0.0.1:${ssh!.pairingPort}/`).then(() => 'open', () => 'closed'), { timeout: 5_000 }).toBe('closed');

        expect(await list()).toMatchObject({ devices: [{ id: device!.id, name: 'iPhone', mode: 'PAIRING_MODE_SSH' }] });
        await client(server.url).deleteDevice({ id: device!.id });
        expect(await list()).toEqual({});
        expect(keysIn(dir)).toEqual([]);
    });

    it.each(ways)('closes the pairing port when the pairing is cancelled, %s', async way => {
        const { server, dir } = servers[way]();
        const start = await client(server.url).createPairing({ mode: PairingMode.SSH, sshHost: 'box', sshPort: 2222, sshUser: 'me' });
        const { connection } = decodePairingQr(start.qrText);
        expect(connection.value).toMatchObject({ port: 2222, user: 'me' });
        await client(server.url).deletePairing({ pairingId: start.pairingId });
        const port = connection.case === 'ssh' ? connection.value.pairingPort : 0;
        await expect.poll(() => fetch(`http://127.0.0.1:${port}/`).then(() => 'open', () => 'closed'), { timeout: 5_000 }).toBe('closed');
        expect(keysIn(dir)).toEqual([]);
    });

    it('refuses the same requests as Node', async () => {
        await same('createPairing', {});
        await same('createPairing', { mode: 'PAIRING_MODE_SSH', sshHost: '  ' });
        await same('deletePairing', { pairingId: 'pair-unknown' });
        await same('deleteDevice', { id: 'dev-unknown' });
    });

    it('refuses the phones another CoC server relays', async () => {
        for (const headers of [{ 'X-Coc-Phone': '1' }, { 'X-Coc-Device': 'dev-1 secret' }]) {
            const phone = client(front.url, headers);
            await expect(phone.listDevices({})).rejects.toMatchObject({ code: Code.PermissionDenied });
            await expect(phone.createPairing({ mode: PairingMode.SSH, sshHost: 'box' })).rejects.toMatchObject({ code: Code.PermissionDenied });
            await expect(phone.deleteDevice({ id: 'x' })).rejects.toMatchObject({ code: Code.PermissionDenied });
        }
    });

    // The stand-in for the `devtunnel` tool would have to be an .exe on Windows.
    it.skipIf(process.platform === 'win32')('pairs a phone over a Dev Tunnel as Node does', async () => {
        const seen = [];
        for (const owners of [phonesIn('node'), phonesIn('server'), WITHOUT_NODE]) {
            const { box, log, env } = tunnelTool();
            const tunnelFront = await startRustFront('127.0.0.1', { ...env, ...owners });
            try {
                const pairing = await client(tunnelFront.url).createPairing({ mode: PairingMode.DEV_TUNNEL });
                const payload = decodePairingQr(pairing.qrText);
                const { url } = payload.connection.value as { url: string };
                const port = /^https:\/\/abc-(\d+)\.usw2\.devtunnels\.ms$/.exec(url)![1];
                const phone = (headers?: Record<string, string>) => client(`http://127.0.0.1:${port}`, headers);
                const asked = { pairingSecret: payload.pairingSecret, name: ' iPhone ' };
                const created = await phone().createDevice(asked);
                const known = { deviceId: created.device!.id, deviceSecret: created.deviceSecret };
                const credential = { 'X-Coc-Device': `${known.deviceId} ${known.deviceSecret}` };
                const refusal = (call: Promise<unknown>) => call.then(() => 'allowed', (error: { code: Code; rawMessage: string }) => [error.code, error.rawMessage]);
                const result = {
                    connection: payload.connection, created,
                    renewed: [await phone().renewTunnelAccess(known), await phone(credential).renewTunnelAccess(known)],
                    refused: [
                        await refusal(phone().createDevice(asked)),
                        await refusal(phone().renewTunnelAccess({ ...known, deviceSecret: 'wrong' })),
                        await refusal(phone().listDevices({})),
                        await refusal(phone(credential).listDevices({})),
                        await refusal(phone(credential).createPairing({ mode: PairingMode.DEV_TUNNEL })),
                    ],
                    letIn: await refusal(phone(credential).getServer({})),
                    strangers: [
                        await refusal(phone().getServer({})),
                        await refusal(phone({ 'X-Coc-Device': `${known.deviceId} wrong` }).getServer({})),
                    ],
                    listed: (await client(tunnelFront.url).listDevices({})).devices.map(device => [device.id, device.name, device.mode]),
                    tool: fs.readFileSync(log, 'utf8').split('\n'),
                };
                await client(tunnelFront.url).deleteDevice({ id: known.deviceId });
                Object.assign(result, { removed: [
                    await refusal(phone(credential).getServer({})),
                    await refusal(phone(credential).renewTunnelAccess(known)),
                ] });
                const text = (_: string, value: unknown) => typeof value === 'bigint' ? value.toString() : value;
                seen.push(JSON.parse(JSON.stringify(result, text).replaceAll(known.deviceId, 'ID').replaceAll(known.deviceSecret, 'SECRET').replaceAll(port, 'PORT')) as Record<string, unknown>);
                delete (seen.at(-1)!.created as { device: { pairedAt?: unknown } }).device.pairedAt;
                delete (seen.at(-1)!.created as { device: { lastSeenAt?: unknown } }).device.lastSeenAt;
            } finally {
                await tunnelFront.close();
                fs.rmSync(box, { recursive: true, force: true });
            }
        }
        expect(seen[1]).toEqual(seen[0]);
        expect(seen[2]).toEqual(seen[0]);
        const expiresAt = { seconds: '1900000000' };
        expect(seen[1]).toMatchObject({
            created: { deviceSecret: 'SECRET', tunnelToken: expect.stringContaining('header-of-token') as string, tunnelTokenExpiresAt: expiresAt },
            renewed: [{ url: 'https://abc-PORT.usw2.devtunnels.ms', expiresAt }, { expiresAt }],
            refused: [[Code.PermissionDenied, expect.any(String)], [Code.PermissionDenied, 'unknown device'], ...Array(3).fill([Code.PermissionDenied, 'phones cannot call this'])],
            letIn: 'allowed',
            strangers: Array(2).fill([Code.Unauthenticated, 'pair this phone with CoC first']),
            removed: [[Code.Unauthenticated, 'pair this phone with CoC first'], [Code.PermissionDenied, 'unknown device']],
            listed: [['ID', 'iPhone', PairingMode.DEV_TUNNEL]],
        });
    }, 90_000);

    // Someone who reaches CoC only from a phone must not be locked out by an update.
    it.skipIf(process.platform === 'win32')('keeps the phones that Node paired', async () => {
        const { box, env } = tunnelTool();
        const dataDir = path.join(box, 'data');
        const authorized = path.join(box, '.ssh', 'authorized_keys');
        const file = (name: string) => fs.readFileSync(path.join(dataDir, name), 'utf8');
        const door = (port: number, headers?: Record<string, string>, host = '127.0.0.1') => client(`http://${host}:${port}`, headers);
        const start = (owner: 'server' | 'node') => startRustFront('127.0.0.1', { ...env, ...phonesIn(owner) }, false, dataDir);
        fs.mkdirSync(dataDir);
        fs.writeFileSync(path.join(dataDir, 'config.yaml'), 'skills:\n  autoUpdate: false\n  defaultSkills: []\n');
        fs.mkdirSync(path.dirname(authorized));
        fs.writeFileSync(authorized, 'ssh-ed25519 AAAA someone-else\n');

        let server = await start('node');
        try {
            const pair = async (mode: PairingMode, name: string, portOf: (connection: NonNullable<ReturnType<typeof decodePairingQr>['connection']['value']>) => { host?: string; port: number }, publicKey = '') => {
                const { connection, pairingSecret } = decodePairingQr((await client(server.url).createPairing({ mode, sshHost: 'box' })).qrText);
                const { host, port } = portOf(connection.value!);
                const { device, deviceSecret } = await door(port, undefined, host).createDevice({ pairingSecret, name, publicKey });
                return { host, port, id: device!.id, headers: { 'X-Coc-Device': `${device!.id} ${deviceSecret}` }, deviceSecret };
            };
            const urlPort = (url: string) => ({ host: new URL(url).hostname, port: Number(new URL(url).port) });
            const tunnel = await pair(PairingMode.DEV_TUNNEL, 'over the tunnel', value => ({ port: Number(/-(\d+)\./.exec((value as { url: string }).url)![1]) }));
            const sshKey = phoneKey();
            const ssh = await pair(PairingMode.SSH, 'over SSH', value => ({ port: (value as { pairingPort: number }).pairingPort }), sshKey);
            const tailnet = tailnetAddress ? await pair(PairingMode.TAILSCALE, 'on the tailnet', value => urlPort((value as { url: string }).url)) : undefined;
            const paired = [tunnel, ssh, ...(tailnet ? [tailnet] : [])];
            const before = { phones: await client(server.url).listDevices({}), keys: fs.readFileSync(authorized, 'utf8'), port: file('tunnel-phone.json') };
            expect(before.phones.devices.map(({ id }) => id).sort()).toEqual(paired.map(({ id }) => id).sort());

            // An update, a restart after it, and the way back.
            for (const owner of ['server', 'server', 'node'] as const) {
                await server.kill();
                server = await start(owner);
                expect(file('tunnel-phone.json')).toBe(before.port);
                expect(fs.readFileSync(authorized, 'utf8')).toBe(before.keys);
                const { devices } = await client(server.url).listDevices({});
                const known = (list: typeof devices) => list.map(({ id, name, mode, pairedAt }) => ({ id, name, mode, pairedAt }));
                expect(known(devices)).toEqual(known(before.phones.devices));

                // The same address and secret, without pairing again.
                await door(tunnel.port, tunnel.headers).getServer({});
                await expect(door(tunnel.port).getServer({})).rejects.toMatchObject({ code: Code.Unauthenticated });
                expect((await door(tunnel.port).renewTunnelAccess({ deviceId: tunnel.id, deviceSecret: tunnel.deviceSecret })).token).not.toBe('');
                if (tailnet) {
                    // CoC's own port differs at each start here, and phones on the tailnet dial that one.
                    const port = Number(new URL(server.url).port);
                    await expect.poll(() => door(port, tailnet.headers, tailnet.host).getServer({}).then(() => 'in', () => 'out')).toBe('in');
                    await expect(door(port, undefined, tailnet.host).getServer({})).rejects.toMatchObject({ code: Code.Unauthenticated });
                }
            }

            await server.kill();
            server = await start('server');
            for (const { id } of paired) {await client(server.url).deleteDevice({ id });}
            await expect(door(tunnel.port, tunnel.headers).getServer({})).rejects.toMatchObject({ code: Code.Unauthenticated });
            expect(JSON.parse(file('devices.json'))).toEqual({ devices: [] });
            expect(fs.readFileSync(authorized, 'utf8').trim()).toBe('ssh-ed25519 AAAA someone-else');
        } finally {
            await server.close();
            fs.rmSync(box, { recursive: true, force: true });
        }
    }, 120_000);
});
