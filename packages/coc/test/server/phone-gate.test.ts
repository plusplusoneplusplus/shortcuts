import * as crypto from 'crypto';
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
import { createPairingPort, createPhoneGateCheck, installTailnetGate, type PairingPort } from '../../src/server/phone-gate';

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
});
