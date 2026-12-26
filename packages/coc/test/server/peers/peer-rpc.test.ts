/**
 * Connect calls between two servers carried by the event channel (`rpc.call`):
 * "home" dials "remote", "remote" cannot dial back.
 */

import * as http from 'http';
import { Code, ConnectError } from '@connectrpc/connect';
import { ChatService, createCocClient } from '@plusplusoneplusplus/coc-api';
import { afterEach, describe, expect, it } from 'vitest';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import type { PeerChannel } from '../../../src/server/peers/peer-channel';
import { PEER_RPC, peerRequestJson, peerTransport, PeerRpcRejected } from '../../../src/server/peers/peer-rpc';
import { openPeer, peerServing, registerOlderPeer, type PeerServer } from '../../helpers/peers';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    while (cleanups.length) {await cleanups.pop()!();}
});

async function open(identity: string): Promise<PeerServer> {
    const peer = await openPeer(identity);
    cleanups.push(peer.close);
    return peer;
}

/** A server whose ChatService answers a stop with who asked. */
const chatPeer = () => peerServing(router => {
    router.service(ChatService, {
        stopChat: (req, ctx) => {
            if (req.id === 'missing') {throw new ConnectError('no such chat', Code.NotFound);}
            return { restoredMessages: [req.id, ctx.requestHeader.get('x-coc-peer') ?? ''] };
        },
    });
}, 'home-id');

/** Until `home` holds a connection to `peer`. */
async function linked(home: PeerChannel, peer: string): Promise<void> {
    const start = Date.now();
    while (!home.status().some(link => link.peer === peer && link.connected)) {
        if (Date.now() - start > 10_000) {throw new Error('no link');}
        await new Promise(r => setTimeout(r, 20));
    }
}

describe('rpc.call between two servers', () => {
    it('gives a call on another server its answers and refusals', async () => {
        const home = chatPeer();
        const chats = createCocClient(ChatService, peerTransport(home, 'remote-id'));
        expect((await chats.stopChat({ id: 'c1' })).restoredMessages).toEqual(['c1', 'home-id']);
        await expect(chats.stopChat({ id: 'missing' })).rejects.toMatchObject({ code: Code.NotFound, rawMessage: 'no such chat' });

        // The JSON form answers the same.
        expect(await peerRequestJson(home, 'remote-id', '/coc.v1.ChatService/StopChat', { id: 'c2' }, 5_000))
            .toEqual({ restoredMessages: ['c2', 'home-id'] });
        await expect(peerRequestJson(home, 'remote-id', '/coc.v1.ChatService/StopChat', { id: 'missing' }, 5_000))
            .rejects.toBeInstanceOf(PeerRpcRejected);
    });

    it('has coc-server on the server it dials answer the call', async () => {
        const [{ channel: home }, { url }] = await Promise.all([open('home-id'), open('remote-id')]);
        home.setPeers([{ identity: 'remote-id', url }]);
        const chats = createCocClient(ChatService, peerTransport(home, 'remote-id'));
        // It has no chat database here, and says so itself.
        await expect(chats.getChat({ id: 'c1' })).rejects.toMatchObject({ code: Code.Unavailable, rawMessage: 'the chat database is not open yet' });
    });

    it('tells an updated server to update the one it calls when that server predates rpc.call, without waiting', async () => {
        const { channel: home } = await open('home-id');
        const handler = createRpcHandler(registerOlderPeer);
        const server = http.createServer((req, res) => { if (!handler(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
        home.setPeers([{ identity: 'remote-id', url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }]);
        await linked(home, 'remote-id');

        const started = Date.now();
        const chats = createCocClient(ChatService, peerTransport(home, 'remote-id', 5_000, 'Devbox'));
        await expect(chats.stopChat({ id: 'c1' })).rejects.toMatchObject({ code: Code.Unimplemented, rawMessage: 'Devbox runs an older CoC that cannot take calls from this server. Update CoC on Devbox.' });
        await expect(peerRequestJson(home, 'remote-id', '/coc.v1.ChatService/StopChat', { id: 'c1' }, 5_000, 'Devbox')).rejects.toThrow(/Update CoC on Devbox/);
        expect(Date.now() - started).toBeLessThan(4_000);
    });

    it('serves only the calls one server may make on another', async () => {
        const [{ channel: home }, { url }] = await Promise.all([open('home-id'), open('remote-id')]);
        home.setPeers([{ identity: 'remote-id', url }]);
        await linked(home, 'remote-id');
        await expect(home.request('remote-id', PEER_RPC, { path: '/coc.v1.ChatService/DeleteChat', header: {}, body: '' }))
            .rejects.toThrow(/cannot be called from another server/);
        // CreateAutomation only launches Ralph: no schedules or other automations.
        const call = (body: unknown, type = 'application/json') => home.request('remote-id', PEER_RPC, {
            path: '/coc.v1.AutomationService/CreateAutomation',
            header: { 'content-type': type, 'connect-protocol-version': '1' },
            body: Buffer.from(JSON.stringify(body)).toString('base64'),
        });
        await expect(call({ cron: { name: 'every hour' } })).rejects.toThrow(/cannot be called from another server/);
        await expect(call({ ralph: { capabilities: {} }, cron: {} })).rejects.toThrow(/cannot be called from another server/);
        await expect(call({ ralph: { capabilities: {} } }, 'application/proto')).rejects.toThrow(/cannot be called from another server/);
        // A Ralph call passes the check and is answered (this test server has no chat database).
        expect(await call({ ralph: { capabilities: {} } })).toMatchObject({ status: 503 });
        // FileService only reads a chat's artifacts: no repo, notes or server files.
        const file = (body: unknown) => home.request('remote-id', PEER_RPC, {
            path: '/coc.v1.FileService/GetFile',
            header: { 'content-type': 'application/json', 'connect-protocol-version': '1' },
            body: Buffer.from(JSON.stringify(body)).toString('base64'),
        });
        for (const kind of ['ROOT_KIND_REPO', 'ROOT_KIND_SERVER', 'ROOT_KIND_NOTES', undefined]) {
            await expect(file({ root: kind ? { kind, id: 'r' } : undefined, path: 'secret' })).rejects.toThrow(/cannot be called from another server/);
        }
        expect(await file({ root: { kind: 'ROOT_KIND_ARTIFACTS', name: 'c1' }, path: 'a1' })).toMatchObject({ status: 500 });
        // UpdateSandbox only puts one away: it is not brought back and gets no repos.
        const sandbox = (body: unknown) => home.request('remote-id', PEER_RPC, {
            path: '/coc.v1.SandboxService/UpdateSandbox',
            header: { 'content-type': 'application/json', 'connect-protocol-version': '1' },
            body: Buffer.from(JSON.stringify(body)).toString('base64'),
        });
        for (const body of [
            { sandbox: { id: 's1', state: 'SANDBOX_STATE_READY' }, updateMask: 'state' },
            { sandbox: { id: 's1', repos: ['app'] }, updateMask: 'repos' },
            { sandbox: { id: 's1', state: 'SANDBOX_STATE_PARKED', repos: ['app'] }, updateMask: 'state,repos' },
            { sandbox: { id: 's1', state: 'SANDBOX_STATE_PARKED' } },
        ]) {
            await expect(sandbox(body)).rejects.toThrow(/cannot be called from another server/);
        }
        expect(await sandbox({ sandbox: { id: 's1', state: 'SANDBOX_STATE_PARKED' }, updateMask: 'state', stopChats: true })).toMatchObject({ status: 503 });
        // A server that does not take a call yet is one to update.
        await expect(peerRequestJson(home, 'remote-id', '/coc.v1.ChatService/DeleteChat', {}, 5_000, 'Devbox')).rejects.toThrow(/Update CoC on Devbox/);
    });

    it('refuses a call sent back up a connection the receiver opened', async () => {
        const [{ channel: home }, { channel: remote, url }] = await Promise.all([open('home-id'), open('remote-id')]);
        home.setPeers([{ identity: 'remote-id', url }]);
        await linked(home, 'remote-id');
        const chats = createCocClient(ChatService, peerTransport(remote, 'home-id'));
        // remote can't dial home; its call rides home's stream, and home won't run it.
        await expect(chats.stopChat({ id: 'c1' })).rejects.toThrow(/may not call it back/);
    }, 20_000);
});
