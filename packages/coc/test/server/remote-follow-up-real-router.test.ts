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
import { resolveModelForProvider, VALID_MODELS } from '@plusplusoneplusplus/coc-agent-sdk';
import { createExecutionServer } from '../../src/server/index';
import type { ExecutionServer } from '../../src/server/types';
import { createWorkspaceDirectory, RemoteChatAdmissionError } from '../../src/server/servers/workspace-directory';

const WORKSPACE = 'ws-destination';
const CONNECTION = 'connection-1';
// A model the destination accepts for the chat's recorded provider.
const MODEL = VALID_MODELS.find(model => resolveModelForProvider('copilot', model).model === model)!;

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

/** The origin's real directory, aimed at `remote` over HTTP, with a recording fetch. */
function directoryFor(remote: Remote, fetchImpl: typeof fetch = fetch) {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const recording = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        calls.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body
            : init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : undefined });
        return fetchImpl(input, init);
    }) as typeof fetch;
    const directory = createWorkspaceDirectory({
        store: new SqliteProcessStore({ dbPath: ':memory:' }),
        remoteServers: { list: () => [{ id: CONNECTION, kind: 'url', effectiveUrl: remote.server.url, serverIdentity: remote.identity } as never] },
        fetchImpl: recording,
    });
    return { directory, calls };
}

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
    return calls.filter(call => call.url.endsWith('/rpc/coc.v1.ChatService/SendMessage'));
}

afterEach(async () => {
    vi.restoreAllMocks();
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

    it('refuses explicit mode changes when the remote lacks the boundary capability', async () => {
        await addChat(remote, 'chat-old');
        const fetchWithoutCapability = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const response = await fetch(input, init);
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            if (!url.endsWith('/api/health')) return response;
            const health = await response.json() as Record<string, unknown>;
            delete health.followUpModeBoundary;
            return new Response(JSON.stringify(health), { status: response.status, headers: response.headers });
        }) as typeof fetch;
        const { directory, calls } = directoryFor(remote, fetchWithoutCapability);

        await expect(directory.postRemoteChat!({
            serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-old', content: 'implement', mode: 'autopilot',
        })).rejects.toMatchObject({ dispatchState: 'not-started', message: expect.stringContaining('does not support safe') });
        expect(sendMessageCalls(calls)).toHaveLength(0);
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
        const failing = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            if (url.endsWith('/rpc/coc.v1.ChatService/GetChat')) {
                throw new TypeError('fetch failed', { cause: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) });
            }
            return fetch(input, init);
        }) as typeof fetch;
        const { directory, calls } = directoryFor(remote, failing);

        await expect(directory.postRemoteChat!({
            serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-timeout', content: 'Do not send',
        })).rejects.toMatchObject({ dispatchState: 'not-started', message: expect.stringContaining('timed out at ChatService.GetChat') });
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
        const losing = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const res = await fetch(input, init);
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            if (url.endsWith('/rpc/coc.v1.ChatService/SendMessage')) {
                await res.arrayBuffer();
                throw new TypeError('fetch failed: socket hang up');
            }
            return res;
        }) as typeof fetch;
        const { directory, calls } = directoryFor(remote, losing);

        const error = await directory.postRemoteChat!({
            serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-lost', content: 'Exactly once',
        }).catch(err => err);

        expect(error).toMatchObject({ dispatchState: 'uncertain' });
        expect(error.message).toContain('Do not send a duplicate follow-up');
        expect(sendMessageCalls(calls)).toHaveLength(1);
        const tasks = await queuedTasks(remote);
        expect(tasks.map(task => task.payload.prompt)).toEqual(['Exactly once']);
    });

    it('reports a server that stops answering as uncertain, not rejected', async () => {
        await addChat(remote, 'chat-down');
        const stalled = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            if (url.endsWith('/rpc/coc.v1.ChatService/SendMessage')) throw new TypeError('fetch failed: ECONNRESET');
            return fetch(input, init);
        }) as typeof fetch;
        const { directory } = directoryFor(remote, stalled);

        await expect(directory.postRemoteChat!({
            serverId: CONNECTION, workspaceId: WORKSPACE, processId: 'chat-down', content: 'Maybe',
        })).rejects.toMatchObject({ dispatchState: 'uncertain' });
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
        expect(onDirectory.calls.map(call => new URL(call.url).pathname)).toEqual(['/rpc/coc.v1.ServerService/GetServer']);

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
        const { directory } = directoryFor(remote, (async () => { throw new TypeError('fetch failed'); }) as typeof fetch);
        await expect(directory.isRemoteAutoProviderRoutingAvailable!(CONNECTION)).rejects.toThrow();
    });
});
