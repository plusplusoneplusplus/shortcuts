/**
 * Phone pairing kept and answered by the Rust front
 * (COC_STORE_OWNER_PAIRINGS=server, COC_SERVICE_OWNER_SERVER_SERVICE=server).
 * Phones still come in through Node, so both processes work on one store: a
 * window opened here is used up there. The home folder is a temporary one: the
 * real authorized_keys is never touched. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { PairingMode, ServerService, createCocClient, createCocTransport, decodePairingQr } from '@plusplusoneplusplus/coc-api';
import { sameServiceAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

function phoneKey(): string {
    const { x } = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }) as { x: string };
    const str = (b: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
    return `ssh-ed25519 ${Buffer.concat([str(Buffer.from('ssh-ed25519')), str(Buffer.from(x, 'base64url'))]).toString('base64')}`;
}

describe.skipIf(why !== undefined)(`Rust front phone pairing${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pairing-home-'));
    const keysFile = path.join(home, '.ssh', 'authorized_keys');
    const keys = () => fs.readFileSync(keysFile, 'utf8').trim().split('\n').filter(Boolean);
    const client = (url: string, headers: Record<string, string> = {}) => createCocClient(ServerService, createCocTransport({
        baseUrl: url, fetch: (input, init) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers } }),
    }));

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', {
            HOME: home, USERPROFILE: home, COC_STORE_OWNER_PAIRINGS: 'server', COC_SERVICE_OWNER_SERVER_SERVICE: 'server',
        });
    });
    afterAll(async () => {
        await front?.close();
        fs.rmSync(home, { recursive: true, force: true });
    });
    const same = (method: string, request: object, byFront = true) => sameServiceAnswer(front.url, ServerService, method, request, byFront);

    it('pairs a phone over SSH through Node, lists it and deletes it', async () => {
        const start = await client(front.url).createPairing({ mode: PairingMode.SSH, sshHost: 'box' });
        const payload = decodePairingQr(start.qrText);
        const ssh = payload.connection.case === 'ssh' ? payload.connection.value : undefined;
        expect(ssh).toMatchObject({ host: 'box', port: 22, user: os.userInfo().username, remotePort: Number(new URL(front.url).port) });
        expect(ssh!.pairingPort).toBeGreaterThan(0);
        expect(keys()).toEqual([expect.stringContaining(`permitopen="127.0.0.1:${ssh!.pairingPort}"`)]);

        const door = client(`http://127.0.0.1:${ssh!.pairingPort}`);
        await expect(door.listDevices({})).rejects.toMatchObject({ code: Code.PermissionDenied });
        const publicKey = phoneKey();
        const { device } = await door.createDevice({ pairingSecret: payload.pairingSecret, name: 'iPhone', publicKey });
        expect(keys()).toEqual([expect.stringContaining(publicKey)]);
        // The last window is used up: the pairing port closes.
        await expect.poll(() => fetch(`http://127.0.0.1:${ssh!.pairingPort}/`).then(() => 'open', () => 'closed'), { timeout: 5_000 }).toBe('closed');

        expect(await same('listDevices', {})).toMatchObject({ devices: [{ id: device!.id, name: 'iPhone', mode: 'PAIRING_MODE_SSH' }] });
        await client(front.url).deleteDevice({ id: device!.id });
        expect(await same('listDevices', {})).toEqual({});
        expect(fs.readFileSync(keysFile, 'utf8').trim()).toBe('');
    });

    it('closes the pairing port when the pairing is cancelled', async () => {
        const start = await client(front.url).createPairing({ mode: PairingMode.SSH, sshHost: 'box', sshPort: 2222, sshUser: 'me' });
        const { connection } = decodePairingQr(start.qrText);
        expect(connection.value).toMatchObject({ port: 2222, user: 'me' });
        await client(front.url).deletePairing({ pairingId: start.pairingId });
        const port = connection.case === 'ssh' ? connection.value.pairingPort : 0;
        await expect.poll(() => fetch(`http://127.0.0.1:${port}/`).then(() => 'open', () => 'closed'), { timeout: 5_000 }).toBe('closed');
        expect(fs.readFileSync(keysFile, 'utf8').trim()).toBe('');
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
});
