import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import { PairingMode, ServerService, createCocClient, createCocTransport, decodePairingQr, runBatchReads } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { createDeviceMethods } from '../../src/server/rpc/device-service';
import { createPairingPort, createPhoneGateCheck, createTunnelPhonePort, installTailnetGate, type PairingPort, type TunnelPhonePort } from '../../src/server/phone-gate';

function phoneKey(): string {
    const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    const q = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
    const str = (b: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
    return `ecdsa-sha2-nistp256 ${Buffer.concat([str(Buffer.from('ecdsa-sha2-nistp256')), str(Buffer.from('nistp256')), str(q)]).toString('base64')} phone`;
}

describe('phone gate', () => {
    let tmp: string;
    let dataDir: string;
    let main: http.Server;
    let mainUrl: string;
    let pairingPort: PairingPort;
    let authorizedKeys: string;
    // Stands in for "the peer is a Tailscale address" (tests only have loopback).
    let tailnetPeers: boolean;
    let dispose: () => void;

    beforeEach(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-phone-gate-'));
        dataDir = path.join(tmp, 'data');
        authorizedKeys = path.join(tmp, 'authorized_keys');
        tailnetPeers = false;
        const gate = createPhoneGateCheck(dataDir);
        const created = createDeviceMethods({
            dataDir, getPort: () => (main.address() as AddressInfo).port, getServer: () => ({ name: 'box', identity: 'id-1' }),
            authorizedKeysPath: authorizedKeys, hostKeyDir: path.join(tmp, 'etc'),
            pairingPort: { ensure: () => pairingPort.ensure(), close: () => pairingPort.close() },
            tailnet: { ensureListening: async () => ({ address: '100.64.0.2', port: (main.address() as AddressInfo).port }) },
        });
        dispose = created.dispose;
        const handleRpc = createRpcHandler(router => router.service(ServerService, created.methods));
        main = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(200); res.end('dashboard'); } });
        main.on('upgrade', (_req, socket: net.Socket) => socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n'));
        installTailnetGate(main, gate, () => tailnetPeers);
        pairingPort = createPairingPort(main, gate);
        await new Promise<void>(resolve => main.listen(0, '127.0.0.1', resolve));
        mainUrl = `http://127.0.0.1:${(main.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        dispose();
        await pairingPort.close();
        main.closeAllConnections();
        await new Promise<void>(resolve => main.close(() => resolve()));
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    const client = (baseUrl: string) => createCocClient(ServerService, createCocTransport({ baseUrl }));
    const upgradeStatus = (port: number) => new Promise<string>(resolve => {
        const socket = net.connect(port, '127.0.0.1', () => socket.write('GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'));
        socket.once('data', d => { resolve(d.toString().split('\r\n')[0]); socket.destroy(); });
    });

    it('SSH one-time keys forward only to a CreateDevice-only pairing port', async () => {
        const payload = decodePairingQr((await client(mainUrl).createPairing({ mode: PairingMode.SSH, sshHost: 'box.example.com', sshUser: 'dev' })).qrText);
        const ssh = payload.connection.value as { remotePort: number; pairingPort: number };
        const mainPort = (main.address() as AddressInfo).port;
        expect(ssh.remotePort).toBe(mainPort);
        expect(ssh.pairingPort).toBeGreaterThan(0);
        expect(ssh.pairingPort).not.toBe(mainPort);
        expect(fs.readFileSync(authorizedKeys, 'utf8')).toContain(`permitopen="127.0.0.1:${ssh.pairingPort}"`);

        const pairingUrl = `http://127.0.0.1:${ssh.pairingPort}`;
        expect((await fetch(`${pairingUrl}/`)).status).toBe(403);
        expect(await upgradeStatus(ssh.pairingPort)).toContain('403');
        await expect(client(pairingUrl).listDevices({})).rejects.toMatchObject({ code: Code.PermissionDenied });
        await expect(client(pairingUrl).createPairing({ mode: PairingMode.SSH, sshHost: 'x' })).rejects.toMatchObject({ code: Code.PermissionDenied });

        const { device } = await client(pairingUrl).createDevice({ pairingSecret: payload.pairingSecret, name: 'iPhone', publicKey: phoneKey() });
        // The phone's own key forwards to the main port; the pairing port closes with the window.
        expect(fs.readFileSync(authorizedKeys, 'utf8')).toContain(`permitopen="127.0.0.1:${mainPort}" ecdsa-sha2-nistp256`);
        expect(fs.readFileSync(authorizedKeys, 'utf8')).toContain(`coc-device-${device!.id}`);
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(pairingPort.listening()).toBe(false);
    });

    it('closes the pairing port when the window is cancelled', async () => {
        const { pairingId } = await client(mainUrl).createPairing({ mode: PairingMode.SSH, sshHost: 'box' });
        expect(pairingPort.listening()).toBe(true);
        await client(mainUrl).deletePairing({ pairingId });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(pairingPort.listening()).toBe(false);
    });

    it('gates tailnet peers on the main server too (wildcard bind)', async () => {
        tailnetPeers = true;
        expect((await fetch(`${mainUrl}/`)).status).toBe(401);
        expect(await upgradeStatus((main.address() as AddressInfo).port)).toContain('401');
        await expect(client(mainUrl).listDevices({})).rejects.toMatchObject({ code: Code.PermissionDenied });
        // CreateDevice stays open: a wrong code is the pairing's own answer.
        await expect(client(mainUrl).createDevice({ pairingSecret: 'nope', name: 'p' })).rejects.toMatchObject({ code: Code.PermissionDenied });
        tailnetPeers = false;
        expect(await (await fetch(`${mainUrl}/`)).text()).toBe('dashboard');
        expect(await upgradeStatus((main.address() as AddressInfo).port)).toContain('101');
        expect((await client(mainUrl).listDevices({})).devices).toEqual([]);
    });

    it('authenticates Tailscale relay reads and refuses pairing through the relay', async () => {
        const payload = decodePairingQr((await client(mainUrl).createPairing({ mode: PairingMode.TAILSCALE })).qrText);
        tailnetPeers = true;
        const registered = await client(mainUrl).createDevice({ pairingSecret: payload.pairingSecret, name: 'phone' });
        const headers = { 'X-Coc-Device': `${registered.device!.id} ${registered.deviceSecret}` };
        const route = `${mainUrl}/remote/${encodeURIComponent('http://127.0.0.1:4001')}`;
        expect((await fetch(`${route}/api/health`)).status).toBe(401);
        expect((await fetch(`${route}/api/health`, { headers })).status).toBe(200);
        for (const method of ['ListDevices', 'CreatePairing', 'DeletePairing', 'DeleteDevice', 'CreateDevice', 'RenewTunnelAccess']) {
            expect((await fetch(`${route}/rpc/coc.v1.ServerService/${method}`, { method: 'POST', headers, body: '{}' })).status).toBe(403);
        }
        expect((await fetch(`${route}/api/%5c..%5crpc`, { headers })).status).toBe(403);
    });
});

describe('Dev Tunnel phone port', () => {
    let tmp: string;
    let dataDir: string;
    let main: http.Server;
    let mainUrl: string;
    let phonePort: TunnelPhonePort;
    let dispose: () => void;

    beforeEach(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-tunnel-phone-'));
        dataDir = path.join(tmp, 'data');
        const gate = createPhoneGateCheck(dataDir);
        const created = createDeviceMethods({
            dataDir, getPort: () => (main.address() as AddressInfo).port, getServer: () => ({ name: 'box', identity: 'id-1' }),
            authorizedKeysPath: path.join(tmp, 'authorized_keys'), hostKeyDir: path.join(tmp, 'etc'),
            // The tunnel URL of the phone port; the relay itself isn't part of this test.
            mintTunnelAccess: async () => ({ url: `http://127.0.0.1:${await phonePort.ensure()}`, token: 'port-token', expiresAt: new Date('2026-12-17T00:00:00Z') }),
        });
        dispose = created.dispose;
        const handleRpc = createRpcHandler(router => router.service(ServerService, {
            ...created.methods,
            batchReads: (req, ctx) => runBatchReads(router, req.reads, { signal: ctx.signal, header: ctx.requestHeader }),
        }));
        main = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(200); res.end('dashboard'); } });
        await new Promise<void>(resolve => main.listen(0, '127.0.0.1', resolve));
        mainUrl = `http://127.0.0.1:${(main.address() as AddressInfo).port}`;
        phonePort = createTunnelPhonePort(main, gate, dataDir, () => (main.address() as AddressInfo).port);
    });

    afterEach(async () => {
        dispose();
        await phonePort.close();
        main.closeAllConnections();
        await new Promise<void>(resolve => main.close(() => resolve()));
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    const client = (baseUrl: string, headers: Record<string, string> = {}) => createCocClient(ServerService, createCocTransport({
        baseUrl, fetch: (input, init) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers } }),
    }));

    it('lets only paired tunnel phones through, and never to device admin', async () => {
        const payload = decodePairingQr((await client(mainUrl).createPairing({ mode: PairingMode.DEV_TUNNEL })).qrText);
        const url = payload.connection.case === 'tunnel' ? payload.connection.value.url : '';
        const port = Number(new URL(url).port);
        expect(port).toBeGreaterThan((main.address() as AddressInfo).port);
        expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'tunnel-phone.json'), 'utf8'))).toEqual({ port });

        expect((await fetch(`${url}/`)).status).toBe(401);
        const registered = await client(url).createDevice({ pairingSecret: payload.pairingSecret, name: 'iPhone' });
        const header = { 'X-Coc-Device': `${registered.device!.id} ${registered.deviceSecret}` };
        expect(await (await fetch(`${url}/`, { headers: header })).text()).toBe('dashboard');
        const remote = `${url}/remote/${encodeURIComponent('http://127.0.0.1:4001')}`;
        expect((await fetch(`${remote}/api/health`)).status).toBe(401);
        expect(await (await fetch(`${remote}/api/health`, { headers: header })).text()).toBe('dashboard');
        for (const method of ['ListDevices', 'CreatePairing', 'DeleteDevice', 'CreateDevice', 'RenewTunnelAccess']) {
            expect((await fetch(`${remote}/rpc/coc.v1.ServerService/${method}`, { method: 'POST', headers: header, body: '{}' })).status).toBe(403);
        }
        await expect(client(url, header).listDevices({})).rejects.toMatchObject({ code: Code.PermissionDenied });
        await expect(client(url, header).createPairing({ mode: PairingMode.DEV_TUNNEL })).rejects.toMatchObject({ code: Code.PermissionDenied });

        // Renewal is open (it proves itself in the body) and names the phone port's URL.
        const renewed = await client(url).renewTunnelAccess({ deviceId: registered.device!.id, deviceSecret: registered.deviceSecret });
        expect(renewed).toMatchObject({ token: 'port-token', url });
        await expect(client(url).renewTunnelAccess({ deviceId: registered.device!.id, deviceSecret: 'wrong' })).rejects.toMatchObject({ code: Code.PermissionDenied });

        // Removing the phone cuts it off.
        await client(mainUrl).deleteDevice({ id: registered.device!.id });
        expect((await fetch(`${url}/`, { headers: header })).status).toBe(401);
    });

    it('refuses device admin to phones inside other calls and through other servers', async () => {
        const payload = decodePairingQr((await client(mainUrl).createPairing({ mode: PairingMode.DEV_TUNNEL })).qrText);
        const url = payload.connection.case === 'tunnel' ? payload.connection.value.url : '';
        const registered = await client(url).createDevice({ pairingSecret: payload.pairingSecret, name: 'iPhone' });
        const listDevices = async (caller: ReturnType<typeof client>) => {
            const results = [];
            for await (const result of caller.batchReads({ reads: [{ method: 'coc.v1.ServerService/ListDevices', requestJson: '{}' }] })) {results.push(result);}
            return results;
        };
        const phone = client(url, { 'X-Coc-Device': `${registered.device!.id} ${registered.deviceSecret}` });
        expect(await listDevices(phone)).toMatchObject([{ responseJson: '', errorCode: 'permission_denied' }]);
        expect(JSON.parse((await listDevices(client(mainUrl)))[0].responseJson).devices).toHaveLength(1);

        // Another CoC server relaying for a phone names it with X-Coc-Phone.
        const relayed = client(mainUrl, { 'X-Coc-Phone': '1' });
        expect(await listDevices(relayed)).toMatchObject([{ responseJson: '', errorCode: 'permission_denied' }]);
        const denied = { code: Code.PermissionDenied };
        await expect(relayed.listDevices({})).rejects.toMatchObject(denied);
        await expect(relayed.createPairing({ mode: PairingMode.DEV_TUNNEL })).rejects.toMatchObject(denied);
        await expect(relayed.deletePairing({ pairingId: 'x' })).rejects.toMatchObject(denied);
        await expect(relayed.deleteDevice({ id: registered.device!.id })).rejects.toMatchObject(denied);
        expect((await client(mainUrl).listDevices({})).devices).toHaveLength(1);
    });

    it('keeps its port across restarts', async () => {
        const first = await phonePort.ensure();
        await phonePort.close();
        // Which ports it tried, and why each one it left failed.
        const listen = http.Server.prototype.listen;
        const failed = new Map<number, string | undefined>();
        const tried: number[] = [];
        const spy = vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (this: http.Server, ...args: unknown[]) {
            const port = args[0] as number;
            tried.push(port);
            this.once('error', (error: NodeJS.ErrnoException) => failed.set(port, error.code));
            return listen.apply(this, args as never);
        });
        let again: number;
        try {
            again = await phonePort.ensure();
        } finally {
            spy.mockRestore();
        }
        expect(tried[0]).toBe(first);
        // The port sits in the ephemeral range: Windows can give it to another
        // program's outgoing connection between the close and the new listen
        // (Dec 26, 52073 -> 52074). Only then may the port move.
        if (again !== first) {expect(failed.get(first), `moved from ${first} to ${again}`).toBe('EADDRINUSE');}
    });

    it.each([
        ['the next port', (port: number, mainPort: number) => port === mainPort + 1],
        ['every nearby port', (port: number) => port !== 0],
    ])('listens elsewhere when Windows has reserved %s', async (_what, reserved) => {
        const mainPort = (main.address() as AddressInfo).port;
        const listen = http.Server.prototype.listen;
        const tried: number[] = [];
        const spy = vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (this: http.Server, ...args: unknown[]) {
            const port = args[0] as number;
            tried.push(port);
            if (!reserved(port, mainPort)) {return listen.apply(this, args as never);}
            process.nextTick(() => this.emit('error', Object.assign(new Error(`listen EACCES: permission denied 127.0.0.1:${port}`), { code: 'EACCES' })));
            return this;
        });
        try {
            const port = await phonePort.ensure();
            expect(tried[0]).toBe(mainPort + 1);
            expect(tried.length).toBeGreaterThan(1);
            expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(401);
            expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'tunnel-phone.json'), 'utf8'))).toEqual({ port });
        } finally {
            spy.mockRestore();
        }
    });
});
