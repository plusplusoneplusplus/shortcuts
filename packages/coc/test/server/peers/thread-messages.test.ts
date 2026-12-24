/**
 * `thread.message`: who may post where, and the trip from a thread in a
 * remote sandbox to its project chat over a real channel.
 */

import * as http from 'http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerPeerService } from '../../../src/server/rpc/peer-service';
import { PeerChannel, type PeerEventIn } from '../../../src/server/peers/peer-channel';
import { handleThreadMessage, registerThreadMessages, THREAD_MESSAGE, type ThreadMessageDeps, type ThreadMessagePayload } from '../../../src/server/peers/thread-messages';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    while (cleanups.length) {await cleanups.pop()!();}
});

/** "home" owns project group-p; "arm" hosts its thread in sandbox sb1; "mac" hosts a sibling. */
function deps(over: Partial<ThreadMessageDeps> = {}) {
    const postedIds = new Set<string>();
    const post = vi.fn(async (input: { processId: string; requestId: string }) => { postedIds.add(`${input.processId}|${input.requestId}`); return { delivery: 'steered' as const }; });
    const send = vi.fn(() => 'id');
    const d: ThreadMessageDeps = {
        channel: { on: vi.fn(), send } as never,
        projectChat: projectId => projectId === 'group-p' ? 'queue_orch' : undefined,
        threadOnPeer: (projectId, sandboxId, peer) => projectId === 'group-p' && sandboxId === 'sb1' && peer === 'arm-id'
            ? { workspaceId: 'remote-ws', processId: 'queue_t1', title: 'Port git' } : undefined,
        remoteThread: (projectId, target) => projectId === 'group-p' && target.processId === 'queue_sib'
            ? { serverId: 'mac', workspaceId: 'ws-mac', processId: 'queue_sib' } : undefined,
        peerIdentity: serverId => serverId === 'mac' ? 'mac-id' : serverId === 'arm' ? 'arm-id' : undefined,
        localChat: async chatId => chatId === 'queue_local' ? { projectId: 'group-p' }
            : chatId === 'queue_hosted' ? { hostedFor: 'home-id' }
                : chatId === 'queue_other' ? { projectId: 'group-q' } : undefined,
        post,
        posted: async (processId, requestId) => postedIds.has(`${processId}|${requestId}`),
        ...over,
    };
    return { d, post, send };
}

function event(from: string, payload: Partial<ThreadMessagePayload>): PeerEventIn<ThreadMessagePayload> {
    return { id: 'e1', type: THREAD_MESSAGE, from, createdAt: '', payload: { target: 'project', content: 'Need a hand', from: { chatId: 'queue_t1' }, ...payload } as ThreadMessagePayload };
}

describe('thread.message', () => {
    it('posts a project thread\'s message to its project chat as a relay from that thread', async () => {
        const { d, post } = deps();
        expect(await handleThreadMessage(d, event('arm-id', { project: 'group-p', sandboxId: 'sb1' })))
            .toEqual({ status: 'delivered', chatId: 'queue_orch', delivery: 'steered' });
        expect(post).toHaveBeenCalledExactlyOnceWith({
            processId: 'queue_orch', content: 'Need a hand',
            relayFrom: { source: 'chat', chatId: 'queue_t1', workspaceId: 'remote-ws', title: 'Port git', role: 'thread' },
            requestId: 'peer:arm-id:e1',
        });
    });

    it('posts once when the same event is handled twice (a crash before the channel recorded it)', async () => {
        const { d, post, send } = deps();
        const again = () => handleThreadMessage(d, event('arm-id', { project: 'group-p', sandboxId: 'sb1' }));
        expect(await again()).toMatchObject({ status: 'delivered', chatId: 'queue_orch' });
        expect(await again()).toMatchObject({ status: 'delivered', chatId: 'queue_orch' });
        expect(post).toHaveBeenCalledOnce();
        // A forward reuses one id, so the next server runs it once too.
        const forward = () => handleThreadMessage(d, event('arm-id', { project: 'group-p', sandboxId: 'sb1', target: 'queue_sib' }));
        await forward();
        await forward();
        expect(send.mock.calls.map(call => (call as unknown[])[3])).toEqual([{ id: 'e1:forward' }, { id: 'e1:forward' }]);
    });

    it('refuses senders that do not host a thread of that project', async () => {
        const { d, post } = deps();
        // Another server claiming the same sandbox.
        expect(await handleThreadMessage(d, event('mac-id', { project: 'group-p', sandboxId: 'sb1' }))).toMatchObject({ status: 'refused' });
        // No project named.
        expect(await handleThreadMessage(d, event('arm-id', {}))).toMatchObject({ status: 'refused' });
        // A chat of another project here.
        expect(await handleThreadMessage(d, event('arm-id', { project: 'group-p', sandboxId: 'sb1', target: 'queue_other' }))).toMatchObject({ status: 'refused' });
        // A chat here the sender has nothing to do with.
        expect(await handleThreadMessage(d, event('mac-id', { target: 'queue_local' }))).toMatchObject({ status: 'refused' });
        expect(await handleThreadMessage(d, event('arm-id', { content: '  ' }))).toMatchObject({ status: 'refused', reason: 'malformed thread message' });
        expect(post).not.toHaveBeenCalled();
    });

    it('posts to a chat here: a thread of the same project, or a sandbox chat hosted for the sender', async () => {
        const { d, post } = deps();
        expect(await handleThreadMessage(d, event('arm-id', { project: 'group-p', sandboxId: 'sb1', target: 'queue_local' }))).toMatchObject({ status: 'delivered', chatId: 'queue_local' });
        expect(await handleThreadMessage(d, event('home-id', { target: 'queue_hosted', from: { chatId: 'queue_orch', title: 'Project chat' } }))).toMatchObject({ status: 'delivered', chatId: 'queue_hosted' });
        expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ processId: 'queue_hosted', relayFrom: expect.objectContaining({ chatId: 'queue_orch', title: 'Project chat' }) }));
    });

    it('passes a message for a sibling on another server on to that server', async () => {
        const { d, post, send } = deps();
        expect(await handleThreadMessage(d, event('arm-id', { project: 'group-p', sandboxId: 'sb1', target: 'queue_sib' }))).toEqual({ status: 'forwarded', chatId: 'queue_sib' });
        expect(send).toHaveBeenCalledExactlyOnceWith('mac-id', THREAD_MESSAGE, { target: 'queue_sib', content: 'Need a hand', from: { chatId: 'queue_t1', title: 'Port git' } }, { id: 'e1:forward' });
        expect(post).not.toHaveBeenCalled();
    });

    it('reaches the project chat from a remote that cannot dial home', async () => {
        const remote = new PeerChannel('arm-id', null);
        const home = new PeerChannel('home-id', null);
        cleanups.push(() => remote.close(), () => home.close());
        const { d, post } = deps({ channel: home });
        registerThreadMessages(d);
        const handler = createRpcHandler(router => registerPeerService(router, remote));
        const server = http.createServer((req, res) => { if (!handler(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));

        // Queued on the remote before home ever connects.
        remote.send('home-id', THREAD_MESSAGE, { project: 'group-p', sandboxId: 'sb1', target: 'project', content: 'Need a hand', from: { chatId: 'queue_t1' } });
        home.setPeers([{ identity: 'arm-id', url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }]);
        const start = Date.now();
        while (post.mock.calls.length === 0) {
            if (Date.now() - start > 10_000) {throw new Error('timed out');}
            await new Promise(r => setTimeout(r, 20));
        }
        expect(post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ processId: 'queue_orch', content: 'Need a hand' }));
    });
});
