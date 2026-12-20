import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { PairingMode, ServerService, createCocClient, createCocTransport, decodePairingQr } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { createDeviceMethods } from '../../src/server/rpc/device-service';
import { createTailnetListener, findTailscaleAddress, type TailnetListener } from '../../src/server/tailnet-listener';

const freePort = () => new Promise<number>(resolve => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => resolve(port));
    });
});

describe('findTailscaleAddress', () => {
    const iface = (address: string, internal = false) => ({ address, family: 'IPv4', internal, netmask: '', mac: '', cidr: null }) as os.NetworkInterfaceInfo;
    it('picks the 100.64.0.0/10 address only', () => {
        expect(findTailscaleAddress({ en0: [iface('192.168.1.5')], utun4: [iface('100.101.7.9')] })).toBe('100.101.7.9');
        expect(findTailscaleAddress({ en0: [iface('100.63.0.1'), iface('100.128.0.1')] })).toBeUndefined();
        expect(findTailscaleAddress({ lo: [iface('100.64.0.1', true)] })).toBeUndefined();
    });
});

describe('Tailscale pairing', () => {
    let tmp: string;
    let main: http.Server;
    let tailnet: TailnetListener;
    let tailnetPort: number;
    let address: string | undefined;

    beforeEach(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-tailnet-'));
        const dataDir = path.join(tmp, 'data');
        tailnetPort = await freePort();
        address = '127.0.0.1';
        // The test listens on a second loopback port in place of the Tailscale address.
        const handleRpc = createRpcHandler(router => router.service(ServerService, createDeviceMethods({
            dataDir, getPort: () => tailnetPort, getServer: () => ({ name: 'mac', identity: 'id-1' }),
            authorizedKeysPath: path.join(tmp, 'authorized_keys'),
            tailnet: { ensureListening: () => tailnet.ensureListening() },
        }).methods));
        main = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(200); res.end('dashboard'); } });
        await new Promise<void>(resolve => main.listen(0, '127.0.0.1', resolve));
        tailnet = createTailnetListener({ main, dataDir, host: '::1', getPort: () => tailnetPort, findAddress: () => address });
    });

    afterEach(async () => {
        await tailnet.close();
        main.closeAllConnections();
        await new Promise<void>(resolve => main.close(() => resolve()));
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    const local = () => createCocClient(ServerService, createCocTransport({ baseUrl: `http://127.0.0.1:${(main.address() as AddressInfo).port}` }));

    it('puts the Tailscale URL in the QR and lets only the paired phone in', async () => {
        const payload = decodePairingQr((await local().createPairing({ mode: PairingMode.TAILSCALE })).qrText);
        const url = `http://127.0.0.1:${tailnetPort}`;
        expect(payload.connection).toEqual({ case: 'tailscale', value: expect.objectContaining({ url }) });

        // Before pairing, only CreateDevice is open on the tailnet listener.
        expect((await fetch(`${url}/`)).status).toBe(401);
        const phone = createCocClient(ServerService, createCocTransport({ baseUrl: url }));
        const registered = await phone.createDevice({ pairingSecret: payload.pairingSecret, name: 'iPhone' });
        expect(registered.device).toMatchObject({ name: 'iPhone', mode: PairingMode.TAILSCALE });
        expect(registered.tunnelToken).toBe('');

        const header = { 'X-Coc-Device': `${registered.device!.id} ${registered.deviceSecret}` };
        expect(await (await fetch(`${url}/`, { headers: header })).text()).toBe('dashboard');
        expect((await fetch(`${url}/`, { headers: { 'X-Coc-Device': `${registered.device!.id} wrong` } })).status).toBe(401);
        const authed = createCocClient(ServerService, createCocTransport({ baseUrl: url, fetch: (input, init) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...header } }) }));
        // Even a paired phone can't manage devices or open more pairing windows.
        await expect(authed.listDevices({})).rejects.toMatchObject({ code: Code.PermissionDenied });
        await expect(authed.createPairing({ mode: PairingMode.TAILSCALE })).rejects.toMatchObject({ code: Code.PermissionDenied });
        expect((await local().listDevices({})).devices).toHaveLength(1);

        // Removing the phone cuts it off at once.
        await local().deleteDevice({ id: registered.device!.id });
        expect((await fetch(`${url}/`, { headers: header })).status).toBe(401);
    });

    it('moves to the next free port when its own is taken there, and keeps it after a restart', async () => {
        const blocker = net.createServer();
        await new Promise<void>(resolve => blocker.listen(tailnetPort, '127.0.0.1', resolve));
        try {
            const payload = decodePairingQr((await local().createPairing({ mode: PairingMode.TAILSCALE })).qrText);
            const url = payload.connection.case === 'tailscale' ? payload.connection.value.url : '';
            const port = Number(new URL(url).port);
            expect(port).toBeGreaterThan(tailnetPort);
            expect(port).toBeLessThanOrEqual(tailnetPort + 10);
            expect((await fetch(`${url}/`)).status).toBe(401);
            // A restart reuses that port, so paired phones keep working.
            await tailnet.close();
            await new Promise<void>(resolve => blocker.close(() => resolve()));
            tailnet = createTailnetListener({ main, dataDir: path.join(tmp, 'data'), host: '::1', getPort: () => tailnetPort, findAddress: () => address });
            expect((await tailnet.ensureListening()).port).toBe(port);
        } finally {
            if (blocker.listening) {await new Promise<void>(resolve => blocker.close(() => resolve()));}
        }
    });

    it('ignores a saved port outside its own range, so phones paired at its own port still connect', async () => {
        await tailnet.close();
        const dataDir = path.join(tmp, 'data');
        fs.mkdirSync(dataDir, { recursive: true });
        const stale = tailnetPort > 40_000 ? tailnetPort - 1_000 : tailnetPort + 1_000;
        fs.writeFileSync(path.join(dataDir, 'tailnet.json'), JSON.stringify({ port: stale }));
        tailnet = createTailnetListener({ main, dataDir, host: '::1', getPort: () => tailnetPort, findAddress: () => address });
        expect((await tailnet.ensureListening()).port).toBe(tailnetPort);
        // The stale file is gone, so the next restart starts from its own port too.
        expect(fs.existsSync(path.join(dataDir, 'tailnet.json'))).toBe(false);
    });

    it('explains when Tailscale is not running', async () => {
        address = undefined;
        await expect(local().createPairing({ mode: PairingMode.TAILSCALE })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    });
});
