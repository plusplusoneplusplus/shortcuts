/**
 * The remote servers run by the Rust front (COC_STORE_OWNER_REMOTE_SERVERS=server,
 * COC_SERVICE_OWNER_SERVER_SERVICE=server). Node answers the same calls with
 * the operations of coc-server, so both must say the same. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RemoteServerKind, RemoteServerStatus, ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { sameServiceAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

describe.skipIf(why !== undefined)(`Rust front remote servers${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    const remote = http.createServer((_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ server: { name: 'box', version: '1.2.3', identity: 'box-1' } }));
    });
    beforeAll(async () => {
        await new Promise<void>(resolve => { remote.listen(0, '127.0.0.1', resolve); });
        front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_REMOTE_SERVERS: 'server', COC_STORE_OWNER_SQLITE: 'server', COC_SERVICE_OWNER_SERVER_SERVICE: 'server',
        });
    });
    afterAll(async () => {
        await front?.close();
        remote.close();
    });
    const same = (method: string, request: object) => sameServiceAnswer(front.url, ServerService, method, request);

    it('keeps one list for both servers', async () => {
        const api = createCocClient(ServerService, createCocTransport({ baseUrl: front.url }));
        const address = `http://127.0.0.1:${(remote.address() as AddressInfo).port}`;
        const { server } = await api.createRemoteServer({ kind: RemoteServerKind.URL, label: 'Box', address });
        expect(server).toMatchObject({ address, status: RemoteServerStatus.ONLINE, serverIdentity: 'box-1' });
        // The new server is checked again in the background, which can fall between the two answers.
        await vi.waitFor(() => same('listRemoteServers', {}));
        await same('createRemoteServer', { kind: 'REMOTE_SERVER_KIND_URL', label: 'Box', address: 'nope' });
        await same('runRemoteServer', { id: server!.id, action: 'REMOTE_SERVER_ACTION_RECONNECT' });
        await same('getRemoteServer', { id: 'gone' });
        await same('updateRemoteServer', { server: { id: server!.id }, updateMask: 'status' });
        await api.deleteRemoteServer({ id: server!.id });
        await same('listRemoteServers', {});
        await same('deleteRemoteServer', { id: server!.id });
    });
});
