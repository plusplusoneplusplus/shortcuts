/**
 * Remote follow-ups and the remote Auto check, end to end through a REAL
 * remote CoC server (`createExecutionServer`: the production router, RPC
 * handler, ChatService, message delivery and queue), reached over HTTP by the
 * origin's real workspace directory.
 *
 * No route is re-registered and no RPC is translated back to REST here. The
 * earlier suites served the deleted `POST /api/processes/:id/message` from a
 * test-only route table, which is why every real follow-up failed with HTTP
 * 404 while they passed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { resolveModelForProvider } from '../../src/agents';
import { createExecutionServer } from '../../src/server/index';
import type { ExecutionServer } from '../../src/server/types';
import { PeerChannel } from '../../src/server/peers/peer-channel';
import type { PeerRpcCall } from '../../src/server/peers/peer-rpc';
import { RemoteChatAdmissionError } from '../../src/server/servers/workspace-directory';
import { createWorkspaceDirectory } from '../helpers/fetch-directory';

const WORKSPACE = 'ws-destination';
const CONNECTION = 'connection-1';
// A model the destination accepts for the chat's recorded provider.
const MODEL = 'gpt-5.4';

interface Remote {
    server: ExecutionServer;
    store: SqliteProcessStore;
    identity: string;
    dataDir: string;
}

const remotes: Remote[] = [];

async function startRemote(features: { autoAgentProviderRouting?: boolean } = {}): Promise<Remote> {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-remote-real-router-'));
    const store = new SqliteProcessStore({ dbPath: ':memory:' });
    const server = await createExecutionServer({
        port: 0, host: '127.0.0.1', dataDir, store,
        // Never read the developer's own config.
        configPath: path.join(dataDir, 'config.yaml'),
        fileConfig: { features } as never,
        // Admitted follow-ups stay in the queue, so the test reads what was admitted.
        queue: { autoStart: false },
    });
    const health = await (await fetch(`${server.url}/api/health`)).json() as { serverIdentity: string };
    const remote = { server, store, identity: health.serverIdentity, dataDir };
    remotes.push(remote);
    return remote;
}

type Hook = (path: string, send: () => Promise<unknown>) => Promise<unknown>;

/**
 * The origin's real directory, aimed at `remote` over a real event channel
 * that dials it; `hook` sees each call (its Connect path) and may fail it.
 * Listing calls still go over HTTP with `fetchImpl`.
 */
function directoryFor(remote: Remote, hook?: Hook, fetchImpl: typeof fetch = fetch) {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-origin-channel-'));
    const channel = new PeerChannel('origin-identity', dataDir);
    channel.setPeers([{ identity: remote.identity, url: remote.server.url }]);
    origins.push(async () => { await channel.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
    const peers: Pick<PeerChannel, 'request'> = {
        request: async <T,>(peer: string, type: string, payload: unknown, timeoutMs?: number) => {
            const call = payload as PeerRpcCall;
            calls.push({ url: `peer:${call.path}`, method: 'POST', body: Buffer.from(call.body, 'base64').toString('utf8') });
            const send = () => channel.request<T>(peer, type, payload, timeoutMs);
            return (hook ? hook(call.path, send) : send()) as Promise<T | undefined>;
        },
    };
    const recording = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        calls.push({ url, method: init?.method ?? 'GET' });
        return fetchImpl(input, init);
    }) as typeof fetch;
    const directory = createWorkspaceDirectory({
        store: new SqliteProcessStore({ dbPath: ':memory:' }),
        remoteServers: { list: () => [{ id: CONNECTION, kind: 'url', effectiveUrl: remote.server.url, serverIdentity: remote.identity } as never] },
        fetchImpl: recording,
        peers,
    });
    return { directory, calls };
}

const origins: Array<() => Promise<void>> = [];

async function addChat(remote: Remote, id: string, overrides: Partial<AIProcess> & { workspaceId?: string } = {}): Promise<void> {
    const { workspaceId = WORKSPACE, ...rest } = overrides;
    await remote.store.addProcess({
        id, type: 'chat', status: 'completed', startTime: new Date(), promptPreview: 'start', fullPrompt: 'start',
        sdkSessionId: `${id}-session`,
        metadata: { type: 'chat', workspaceId, provider: 'copilot', mode: 'ask' },
        conversationTurns: [
            { role: 'user', content: 'start', timestamp: new Date(), turnIndex: 0, timeline: [] },
            { role: 'assistant', content: 'done', timestamp: new Date(), turnIndex: 1, timeline: [] },
        ],
        ...rest,
    } as AIProcess);
}

/**
 * Every waiting task the remote admitted, with its full payload, read from the
 * remote's own queue store (GetQueue answers only a summary payload). The
 * count is checked against the real ChatService.GetQueue answer too.
 */
async function queuedTasks(remote: Remote): Promise<Array<{ id: string; payload: Record<string, any> }>> {
    const res = await fetch(`${remote.server.url}/rpc/coc.v1.ChatService/GetQueue`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' }, body: '{}',
    });
    expect(res.status).toBe(200);
    const listed = ((await res.json()) as { queue?: { queued?: Array<{ task?: { id: string } }> } }).queue?.queued ?? [];
    const rows = remote.store.getDatabase().prepare("SELECT id, payload FROM queue_tasks WHERE status = 'queued' ORDER BY created_at")
        .all() as Array<{ id: string; payload: string }>;
    expect(rows.map(row => row.id).sort()).toEqual(listed.flatMap(item => item.task ? [item.task.id] : []).sort());
    return rows.map(row => ({ id: row.id, payload: JSON.parse(row.payload) }));
}

function sendMessageCalls(calls: Array<{ url: string; method: string; body?: string }>) {
    return calls.filter(call => call.url.endsWith('/coc.v1.ChatService/SendMessage'));
}

afterEach(async () => {
    vi.restoreAllMocks();
    for (const close of origins.splice(0)) {await close();}
    for (const remote of remotes.splice(0)) {
        await remote.server.close();
        remote.store.close?.();
        fs.rmSync(remote.dataDir, { recursive: true, force: true });
    }
});

describe('remote follow-up through the real remote router', () => {
    let remote: Remote;
    beforeEach(async () => { remote = await startRemote(); });

    it('admits a queued follow-up on ChatService.SendMessage with content, mode, model and workspace scope', async () => {
        await addChat(remote, 'chat-queue');
        const { directory, calls } = directoryFor(remote);

        const result = await directory.postRemoteChat!({
            serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-queue',
            content: 'Please continue the fix', mode: 'autopilot', model: MODEL, deliveryMode: 'enqueue',
        });

        expect(result.serverIdentity).toBe(remote.identity);
        expect(result.processId).toBe('chat-queue');
        expect(result.turnIndex).toBe(2);
        // The removed REST route is never called; the follow-up rides SendMessage once.
        expect(calls.some(call => call.url.includes('/api/processes/'))).toBe(false);
        const sends = sendMessageCalls(calls);
        expect(sends).toHaveLength(1);
        const wire = JSON.parse(sends[0].body!);
        expect(wire).toMatchObject({ chatId: 'chat-queue', text: 'Please continue the fix', workspaceId: WORKSPACE, deliveryOnly: true });
        expect(wire.options).toMatchObject({ mode: 'autopilot', modeBoundary: true });
        expect(typeof wire.idempotencyKey).toBe('string');

        // What the remote actually admitted: one follow-up task with the exact options.
        const tasks = await queuedTasks(remote);
        expect(tasks).toHaveLength(1);
        expect(tasks[0].payload).toMatchObject({
            kind: 'chat', processId: 'chat-queue', workspaceId: WORKSPACE, prompt: 'Please continue the fix',
            mode: 'autopilot', model: MODEL, provider: 'copilot', deliveryMode: 'enqueue',
        });
        const proc = await remote.store.getProcess('chat-queue');
        expect(proc?.conversationTurns?.at(-1)).toMatchObject({ role: 'user', turnIndex: 2 });
    });

    it('refuses a follow-up to a remote that has not identified itself, sending nothing', async () => {
        await addChat(remote, 'chat-anon');
        const { directory, calls } = directoryFor({ ...remote, identity: '' });

        await expect(directory.postRemoteChat!({
            serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-anon', content: 'implement',
        })).rejects.toMatchObject({ dispatchState: 'not-started' });
        expect(calls).toHaveLength(0);
    });

    it('rejects a mode change on a remote Ralph conversation', async () => {
        await addChat(remote, 'chat-ralph', {
            metadata: { type: 'chat', workspaceId: WORKSPACE, provider: 'copilot', mode: 'ralph' },
        } as never);
        const { directory } = directoryFor(remote);
        await expect(directory.postRemoteChat!({
            serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-ralph', content: 'implement', mode: 'autopilot',
        })).rejects.toMatchObject({ dispatchState: 'rejected', message: expect.stringContaining('mode transition') });
        expect(await queuedTasks(remote)).toHaveLength(0);
    });

    it('carries steer delivery as immediate', async () => {
        await addChat(remote, 'chat-steer');
        const { directory } = directoryFor(remote);

        await directory.postRemoteChat!({
            serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-steer', content: 'Steer this', deliveryMode: 'steer',
        });

        const tasks = await queuedTasks(remote);
        expect(tasks).toHaveLength(1);
        expect(tasks[0].payload).toMatchObject({ processId: 'chat-steer', prompt: 'Steer this', deliveryMode: 'immediate' });
    });

    it('buffers two follow-ups on a busy chat in order, with attachments, mode and the recorded provider', async () => {
        await addChat(remote, 'chat-busy', {
            status: 'running',
            metadata: { type: 'chat', workspaceId: WORKSPACE, provider: 'copilot', mode: 'autopilot' },
            activeProviderSession: { provider: 'codex', sessionId: 'codex-session', segmentId: 'codex-segment', firstTurnIndex: 0 },
        } as never);
        const { directory, calls } = directoryFor(remote);
        const note = Buffer.from('remote attachment body').toString('base64');
        const input = { serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-busy', mode: 'autopilot' as const, deliveryMode: 'enqueue' as const };

        const first = await directory.postRemoteChat!({ ...input, content: 'First requested turn',
            attachments: [{ name: 'notes.txt', mimeType: 'text/plain', size: 22, dataUrl: `data:text/plain;base64,${note}` }] });
        const second = await directory.postRemoteChat!({ ...input, content: 'Second requested turn' });

        expect(first).toEqual({ serverIdentity: remote.identity, processId: 'chat-busy', turnIndex: -1, delivery: 'queued' });
        expect(second.turnIndex).toBe(-1);
        expect(sendMessageCalls(calls)).toHaveLength(2);
        const proc = await remote.store.getProcess('chat-busy', WORKSPACE);
        expect(proc?.pendingMessages?.map(message => message.content)).toEqual(['First requested turn', 'Second requested turn']);
        expect(proc?.pendingMessages?.every(message => message.mode === 'autopilot' && message.provider === 'codex')).toBe(true);
        expect(proc?.pendingMessages?.[0].fileAttachmentMeta).toEqual([expect.objectContaining({ name: 'notes.txt', category: 'text' })]);
        expect(proc?.conversationTurns).toHaveLength(2);
        expect(await queuedTasks(remote)).toHaveLength(0);
    });

    it('never sends to a same-id chat in another workspace', async () => {
        await addChat(remote, 'chat-elsewhere', { workspaceId: 'other-workspace' });
        const { directory, calls } = directoryFor(remote);

        await expect(directory.postRemoteChat!({
            serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-elsewhere', content: 'Do not send elsewhere',
        })).rejects.toMatchObject({ dispatchState: 'not-started' });

        expect(sendMessageCalls(calls)).toHaveLength(0);
        expect((await remote.store.getProcess('chat-elsewhere'))?.conversationTurns).toHaveLength(2);
    });

    it('reports a verification timeout at GetChat without sending a follow-up', async () => {
        await addChat(remote, 'chat-timeout');
        const { directory, calls } = directoryFor(remote, async (path, send) => {
            if (path.endsWith('.ChatService/GetChat')) {throw new Error('no answer in time; the event may or may not have been handled');}
            return send();
        });

        await expect(directory.postRemoteChat!({
            serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-timeout', content: 'Do not send',
        })).rejects.toMatchObject({ dispatchState: 'not-started', message: expect.stringContaining('timed out at ChatService.GetChat (no answer in time') });
        expect(sendMessageCalls(calls)).toHaveLength(0);
        expect(await queuedTasks(remote)).toHaveLength(0);
    });

    it('reports a definite refusal from the real handler as rejected, with nothing admitted', async () => {
        // A stopped chat with no saved session: the message handler answers 409.
        await addChat(remote, 'chat-stopped', { status: 'cancelled', sdkSessionId: undefined });
        const { directory, calls } = directoryFor(remote);

        const error = await directory.postRemoteChat!({
            serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-stopped', content: 'Continue',
        }).catch(err => err);

        expect(error).toBeInstanceOf(RemoteChatAdmissionError);
        expect(error).toMatchObject({ dispatchState: 'rejected' });
        expect(error.message).toContain('HTTP 409');
        expect(sendMessageCalls(calls)).toHaveLength(1);
        expect((await remote.store.getProcess('chat-stopped'))?.conversationTurns).toHaveLength(2);
        expect(await queuedTasks(remote)).toHaveLength(0);
    });

    it('reports a lost answer after real admission as uncertain and never resends', async () => {
        await addChat(remote, 'chat-lost');
        // The request reaches the real server, which admits it; the answer is lost on the way back.
        const { directory, calls } = directoryFor(remote, async (path, send) => {
            const answer = await send();
            if (path.endsWith('.ChatService/SendMessage')) {throw new Error('the connection dropped');}
            return answer;
        });

        const error = await directory.postRemoteChat!({
            serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-lost', content: 'Exactly once',
        }).catch(err => err);

        // Message and state together, so a failure shows why (a verification failure names its cause).
        expect({ dispatchState: error.dispatchState, message: error.message })
            .toMatchObject({ dispatchState: 'uncertain', message: expect.stringContaining('Do not send a duplicate follow-up') });
        expect(sendMessageCalls(calls)).toHaveLength(1);
        const tasks = await queuedTasks(remote);
        expect(tasks.map(task => task.payload.prompt)).toEqual(['Exactly once']);
    });

    it('reports a server that stops answering as uncertain, not rejected', async () => {
        await addChat(remote, 'chat-down');
        const { directory } = directoryFor(remote, async (path, send) => {
            if (path.endsWith('.ChatService/SendMessage')) {throw new Error('server origin cannot be reached');}
            return send();
        });

        await expect(directory.postRemoteChat!({
            serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-down', content: 'Maybe',
        })).rejects.toMatchObject({ dispatchState: 'uncertain' });
    });
});

describe('mixed versions', () => {
    let remote: Remote;
    beforeEach(async () => { remote = await startRemote(); });

    /** A peer that drops `rpc.call` unhandled, as a server on an older CoC does. */
    const olderPeer = { request: async () => undefined };

    it('refuses a follow-up to a server that predates rpc.call with an update message, sending nothing', async () => {
        await addChat(remote, 'chat-old');
        const directory = createWorkspaceDirectory({
            store: new SqliteProcessStore({ dbPath: ':memory:' }),
            remoteServers: { list: () => [{ id: CONNECTION, label: 'Devbox', kind: 'url', effectiveUrl: remote.server.url, serverIdentity: remote.identity } as never] },
            peers: olderPeer,
        });
        await expect(directory.postRemoteChat!({ serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-old', content: 'Go' }))
            .rejects.toMatchObject({ dispatchState: 'not-started', message: expect.stringContaining('Update CoC on Devbox') });
        await expect(directory.cancelRemoteChat!({ serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-old' }))
            .rejects.toThrow(/Update CoC on Devbox/);
        expect(await queuedTasks(remote)).toHaveLength(0);
    });

    it('refuses a new chat on a server that predates rpc.call with an update message, and lists it offline', async () => {
        const directory = createWorkspaceDirectory({
            store: new SqliteProcessStore({ dbPath: ':memory:' }),
            remoteServers: { list: () => [{ id: CONNECTION, label: 'Devbox', kind: 'url', effectiveUrl: remote.server.url, serverIdentity: remote.identity } as never] },
            peers: olderPeer,
        });
        const task = { type: 'chat', payload: { kind: 'chat', prompt: 'Start', workspaceId: WORKSPACE, mode: 'ask' } };
        await expect(directory.startRemoteChat({ serverId: CONNECTION, kind: 'queue', body: task }))
            .rejects.toMatchObject({ dispatchState: 'not-started', message: expect.stringContaining('Update CoC on Devbox') });
        await expect(directory.isRemoteAutoProviderRoutingAvailable!(CONNECTION)).rejects.toThrow(/Update CoC on Devbox/);
        expect((await directory.list()).servers.find(server => server.serverId === CONNECTION)).toMatchObject({ online: false });
        expect(await queuedTasks(remote)).toHaveLength(0);
    });

    it('starts a chat and lists repos and chats over the event channel, with no HTTP call', async () => {
        await addChat(remote, 'chat-listed');
        const { directory, calls } = directoryFor(remote);
        const task = { type: 'chat', payload: { kind: 'chat', prompt: 'Start', workspaceId: WORKSPACE, mode: 'ask' } };
        const started = await directory.startRemoteChat({ serverId: CONNECTION, kind: 'queue', body: task });
        expect(started).toMatchObject({ serverIdentity: remote.identity, processId: expect.stringMatching(/^queue_/) });
        expect((await directory.listRemoteChats!(CONNECTION, WORKSPACE, 10)).map(chat => chat.id)).toContain('chat-listed');
        expect((await directory.list()).servers.find(server => server.serverId === CONNECTION)).toMatchObject({ online: true });
        expect(calls.every(call => call.url.startsWith('peer:'))).toBe(true);
        expect(calls.map(call => call.url)).toEqual(expect.arrayContaining([
            'peer:/coc.v1.ChatService/CreateChat', 'peer:/coc.v1.ChatService/ListChats', 'peer:/coc.v1.ProjectService/ListRepos',
        ]));
    });

    it('still takes a follow-up from a server on an older CoC, which sends it over HTTP', async () => {
        await addChat(remote, 'chat-new');
        const res = await fetch(`${remote.server.url}/rpc/coc.v1.ChatService/SendMessage`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' },
            body: JSON.stringify({ chatId: 'chat-new', text: 'From an older origin', workspaceId: WORKSPACE, deliveryOnly: true, idempotencyKey: 'k1', options: { deliveryMode: 'enqueue' } }),
        });
        expect(res.status).toBe(200);
        expect((await queuedTasks(remote)).map(task => task.payload.prompt)).toEqual(['From an older origin']);
    });
});

describe('remote stop through the real remote router', () => {
    let remote: Remote;
    beforeEach(async () => { remote = await startRemote(); });

    it('stops a running remote chat over the event channel', async () => {
        await addChat(remote, 'chat-run', { status: 'running' });
        const { directory, calls } = directoryFor(remote);
        const result = await directory.cancelRemoteChat!({ serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-run' });
        expect(result).toMatchObject({ serverIdentity: remote.identity, processId: 'chat-run', outcome: 'stopped' });
        expect(calls.map(call => call.url)).toContain('peer:/coc.v1.ChatService/StopChat');
        expect((await remote.store.getProcess('chat-run'))?.status).not.toBe('running');
    });

    it('answers a finished chat without stopping anything', async () => {
        await addChat(remote, 'chat-done');
        const { directory, calls } = directoryFor(remote);
        expect(await directory.cancelRemoteChat!({ serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-done' }))
            .toMatchObject({ outcome: 'already-finished', status: 'completed' });
        expect(calls.map(call => call.url)).not.toContain('peer:/coc.v1.ChatService/StopChat');
    });
});

describe('remote Auto availability through the real remote router', () => {
    it('is true only when the remote config turns Auto on, matching what CreateChat admits', async () => {
        const on = await startRemote({ autoAgentProviderRouting: true });
        const off = await startRemote({ autoAgentProviderRouting: false });
        const onDirectory = directoryFor(on);
        const offDirectory = directoryFor(off);

        expect(await onDirectory.directory.isRemoteAutoProviderRoutingAvailable!(CONNECTION)).toBe(true);
        expect(await offDirectory.directory.isRemoteAutoProviderRoutingAvailable!(CONNECTION)).toBe(false);
        expect(onDirectory.calls.map(call => call.url)).toEqual(['peer:/coc.v1.ServerService/GetServer']);

        // The answer matches the remote's own admission of an Auto chat.
        const autoTask = {
            type: 'chat',
            payload: { kind: 'chat', prompt: 'Pick a provider', workspaceId: WORKSPACE, mode: 'ask', context: { autoProviderRouting: { requested: true } } },
        };
        const admitted = await onDirectory.directory.startRemoteChat({ serverId: CONNECTION, kind: 'queue', body: autoTask });
        expect(admitted.serverIdentity).toBe(on.identity);
        expect(admitted.processId).toMatch(/^queue_/);
        await expect(offDirectory.directory.startRemoteChat({ serverId: CONNECTION, kind: 'queue', body: autoTask }))
            .rejects.toMatchObject({ dispatchState: 'rejected' });
        expect(await queuedTasks(off)).toHaveLength(0);
    });

    it('does not report Auto as off when the remote cannot be reached', async () => {
        const remote = await startRemote({ autoAgentProviderRouting: true });
        const { directory } = directoryFor(remote, async () => { throw new Error(`server ${remote.identity} cannot be reached from here`); });
        await expect(directory.isRemoteAutoProviderRoutingAvailable!(CONNECTION)).rejects.toThrow();
    });
});
