import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { RepoQueueRegistry, SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import type { BotControlSource } from '@plusplusoneplusplus/forge/ai';
import { createWebSocketInfrastructure } from '../../src/server/infrastructure/websocket-infrastructure';
import { toProcessSummary, type ProcessWebSocketServer, type ServerMessage } from '../../src/server/streaming/websocket';
import { MultiRepoQueueRouter } from '../../src/server/queue/multi-repo-queue-router';
import { createBotControlMetadata } from '../../src/server/messaging/bot-control-metadata';
import { readRepoQueueSnapshot } from '../../src/server/routes/queue-stats';
import { createRouter } from '../../src/server/shared/router';

describe('bot control realtime read boundary', () => {
    let dir: string;
    let store: SqliteProcessStore;
    let bridge: MultiRepoQueueRouter;
    let enabled: boolean;
    let baseUrl: string;
    let ws: ProcessWebSocketServer;
    const servers: http.Server[] = [];
    const sockets: ProcessWebSocketServer[] = [];
    let events: ServerMessage[];

    async function serve(getEnabled?: () => boolean) {
        const server = http.createServer(createRouter({ routes: [], spaHtml: '' }));
        const socket = createWebSocketInfrastructure(server, store, bridge, bridge.registry,
            undefined, undefined, getEnabled);
        servers.push(server);
        sockets.push(socket);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing test server address');
        return { url: `http://127.0.0.1:${address.port}`, socket };
    }

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-bot-realtime-'));
        store = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
        bridge = new MultiRepoQueueRouter(new RepoQueueRegistry(), store, { autoStart: false });
        for (const id of ['ws-first', 'ws-second']) {
            const rootPath = path.join(dir, id);
            await store.registerWorkspace({ id, name: id, rootPath });
            bridge.registerRepoId(id, rootPath);
            bridge.registry.getQueueForRepo(rootPath).pause();
        }
        enabled = true;
        events = [];
        const owner = await serve(() => enabled);
        baseUrl = owner.url;
        ws = owner.socket;
        // Every published event, as the change feed sees it (serialized like the old /ws broadcast).
        ws.onProcessEvent(message => {
            events.push(JSON.parse(JSON.stringify(message)));
        });
    });

    afterEach(async () => {
        sockets.splice(0).forEach(socket => socket.closeAll());
        await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) =>
            server.close(error => error ? reject(error) : resolve()))));
        bridge.dispose();
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
        vi.restoreAllMocks();
        expect(JSON.stringify(events)).not.toMatch(/controllerKey|externalThreadUrl|private-value/);
    });

    function presentation(source: BotControlSource) {
        return { state: 'active', source, controllerLabel: createBotControlMetadata(source).controllerLabel };
    }

    async function add(source?: BotControlSource, extras: Partial<AIProcess> = {}) {
        const process: AIProcess = {
            id: 'topic', type: 'chat', promptPreview: 'A conversation', status: 'completed',
            startTime: new Date('2026-01-01T00:00:00Z'),
            metadata: { type: 'chat', workspaceId: 'ws-first', provider: 'codex',
                ...(source ? { botControl: createBotControlMetadata(source) } : {}) },
            conversationTurns: [{ role: 'user', content: 'Hello', timestamp: new Date(), turnIndex: 0 }],
            ...extras,
        };
        await store.addProcess(process);
        return process;
    }

    function enqueue(source?: BotControlSource, workspaceId = 'ws-first', processId?: string) {
        const manager = bridge.registry.getQueueForRepo(path.join(dir, workspaceId));
        const id = manager.enqueue({
            type: 'chat', priority: 'normal', repoId: workspaceId, config: {},
            payload: { kind: 'chat', mode: 'ask', prompt: 'A conversation', workspaceId, processId, provider: 'codex' },
            ...(source ? { botControl: createBotControlMetadata(source) } : {}),
        });
        const task = manager.getTask(id);
        if (!task) throw new Error('Missing admitted task');
        return task;
    }

    function queueEvents() {
        return events.filter((event): event is Extract<ServerMessage, { type: 'queue-updated' }> =>
            event.type === 'queue-updated');
    }

    /** What a client reads after a queue signal. */
    function queue(workspaceId = 'ws-first') {
        return readRepoQueueSnapshot({ bridge, store, botManagedConversationsEnabled: () => enabled }, workspaceId);
    }

    it.each(['teams', 'whatsapp'] as const)('projects %s process changes without private authority', async source => {
        const proc = await add(source);
        const added = events.find(event => event.type === 'process-added');
        expect(added).toMatchObject({ process: { id: 'topic', workspaceId: 'ws-first', botControl: presentation(source) } });
        await store.updateProcess('topic', { metadata: { type: 'chat', workspaceId: 'ws-first', provider: 'codex' } }, proc.metadata);
        expect(events.at(-1)).toMatchObject({ type: 'process-updated', process: { id: 'topic' } });
        expect(events.at(-1)).not.toHaveProperty('process.botControl');
        expect(proc.metadata?.botControl).toEqual(createBotControlMetadata(source));
    });

    it('uses the live owning-server gate, also with independent sockets', async () => {
        const proc = await add('teams');
        const ownerObserver = store.onProcessChange;
        const other = await serve();
        const otherObserver = store.onProcessChange;
        store.onProcessChange = event => { ownerObserver?.(event); otherObserver?.(event); };
        const otherEvents: ServerMessage[] = [];
        other.socket.onProcessEvent(message => otherEvents.push(JSON.parse(JSON.stringify(message))));
        for (const gate of [false, true, false]) {
            enabled = gate;
            await store.updateProcess('topic', { title: `Gate ${gate}` });
            const ownerUpdate = events.filter(event => event.type === 'process-updated').at(-1);
            expect(Boolean(ownerUpdate?.process.botControl)).toBe(gate);
            bridge.emit('queueChange', { repoPath: path.join(dir, 'ws-first'), repoId: 'ws-first', type: 'refresh' });
            expect(toProcessSummary(proc, gate).botControl).toEqual(gate ? presentation('teams') : undefined);
        }
        expect(otherEvents.every(event => !JSON.stringify(event).includes('botControl'))).toBe(true);
        expect((await store.getProcess('topic'))?.metadata?.botControl).toBeDefined();
    });

    it.each(['teams', 'whatsapp'] as const)('projects an unmarked fork of a %s-controlled conversation', async source => {
        await add(source);
        await store.forkProcess('topic', 'fork');
        const added = events.filter(event => event.type === 'process-added');
        expect(added.at(-1)).toMatchObject({ process: { id: 'fork', workspaceId: 'ws-first' } });
        expect(added.at(-1)).not.toHaveProperty('process.botControl');
    });

    it.each([
        undefined, null, 'private-value', { state: 'active', source: 'teams' },
        { ...createBotControlMetadata('teams'), account: 'private-value' },
        { ...createBotControlMetadata('teams'), controllerLabel: 'private-value' },
    ])('omits invalid or missing control from all realtime projections: %j', async value => {
        const proc = await add();
        proc.metadata = { type: 'chat', workspaceId: 'ws-first', botControl: value };
        await store.updateProcess('topic', { metadata: proc.metadata });
        expect(toProcessSummary(proc, true)).not.toHaveProperty('botControl');
        const task = enqueue(undefined, 'ws-first', 'topic');
        expect((await queue()).queued.find(row => row.id === task.id)).not.toHaveProperty('botControl');
    });

    it.each(['https://teams.microsoft.com/l/message/thread/item?token=private-value', 'javascript:private-value'])(
        'omits unsupported or unauthorized saved links without erasing valid control: %s', async url => {
            await add(undefined, { metadata: { type: 'chat', workspaceId: 'ws-first',
                botControl: { ...createBotControlMetadata('teams'), externalThreadUrl: url } } });
            expect(events[0]).toMatchObject({ process: { botControl: presentation('teams') } });
        });

    it.each(['teams', 'whatsapp'] as const)('signals a %s admission once, and the queue then shows who controls it', async source => {
        const task = enqueue(source);
        expect(queueEvents()).toEqual([{ type: 'queue-updated', repoId: 'ws-first' }]);
        expect((await queue()).queued[0]).toMatchObject({ id: task.id, repoId: 'ws-first', botControl: presentation(source) });
        expect(task.botControl).toEqual(createBotControlMetadata(source));
    });

    it('signals a queued or running task whose chat changes hands, and shows the current owner', async () => {
        const task = enqueue('teams');
        events.length = 0;
        const proc = await add('whatsapp', { id: `queue_${task.id}`, status: 'running' });
        expect(queueEvents()).toEqual([{ type: 'queue-updated', repoId: 'ws-first' }]);
        expect((await queue()).queued[0].botControl).toEqual(presentation('whatsapp'));
        bridge.registry.getQueueForRepo(path.join(dir, 'ws-first')).markStarted(task.id);
        expect((await queue()).running[0].botControl).toEqual(presentation('whatsapp'));
        events.length = 0;
        await store.updateProcess(proc.id, { metadata: { type: 'chat', workspaceId: 'ws-first' } }, proc.metadata);
        expect(queueEvents()).toEqual([{ type: 'queue-updated', repoId: 'ws-first' }]);
        expect((await queue()).running[0]).not.toHaveProperty('botControl');
    });

    it('keeps human/automated follow-ups controlled without claiming ordinary automation', async () => {
        await add('teams');
        enqueue(undefined, 'ws-first', 'topic');
        const automated = enqueue('whatsapp', 'ws-first', 'topic');
        const ordinary = enqueue();
        const rows = (await queue()).queued;
        expect(rows).toHaveLength(3);
        expect(rows.find(row => row.id === automated.id)?.botControl).toEqual(presentation('teams'));
        expect(rows.find(row => row.id === ordinary.id)).not.toHaveProperty('botControl');
    });

    it('neither signals the queue nor rereads its chats on unrelated process updates', async () => {
        await add('teams');
        enqueue(undefined, 'ws-first', 'topic');
        events.length = 0;
        const read = vi.spyOn(store, 'getProcess');
        await store.updateProcess('topic', { title: 'Updated title' });
        // The process event carries the header only: no full (all-turns) read.
        expect(read).not.toHaveBeenCalled();
        expect(queueEvents()).toHaveLength(0);
        expect(events[0]).toMatchObject({ type: 'process-updated', process: { botControl: presentation('teams') } });
    });

    it('isolates workspaces and suppresses forged cross-workspace follow-up provenance', async () => {
        await add('teams');
        const other = enqueue('whatsapp', 'ws-second');
        const mismatch = enqueue('whatsapp', 'ws-second', 'topic');
        const rows = (await queue('ws-second')).queued;
        expect(rows).toHaveLength(2);
        expect((await queue()).queued).toHaveLength(0);
        expect(rows.find(row => row.id === other.id)?.botControl).toEqual(presentation('whatsapp'));
        expect(rows.find(row => row.id === mismatch.id)).not.toHaveProperty('botControl');
    });

    it('signals the original queue when its controlled target moves to another workspace', async () => {
        await add('teams');
        enqueue('whatsapp', 'ws-first', 'topic');
        events.length = 0;
        await store.updateProcess('topic', { metadata: { type: 'chat', workspaceId: 'ws-second',
            botControl: createBotControlMetadata('teams') } });
        expect(queueEvents()).toEqual([{ type: 'queue-updated', repoId: 'ws-first' }]);
        expect((await queue()).queued[0]).not.toHaveProperty('botControl');
    });

    it('signals without reading any chat', () => {
        const read = vi.spyOn(store, 'getProcess');
        enqueue('teams');
        expect(queueEvents()).toHaveLength(1);
        expect(read).not.toHaveBeenCalled();
    });

    it('sends safe managed process updates over an actual WebSocket (its browser-control relay)', async () => {
        const socket = new WebSocket(baseUrl.replace('http:', 'ws:') + '/ws');
        const messages: ServerMessage[] = [];
        socket.on('message', data => messages.push(JSON.parse(data.toString())));
        try {
            await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
            socket.send(JSON.stringify({ type: 'ping' }));
            await vi.waitFor(() => expect(messages.some(message => message.type === 'pong')).toBe(true));
            await add('teams');
            await store.updateProcess('topic', { title: 'Updated title' });
            await vi.waitFor(() => expect(messages.some(message => message.type === 'process-updated')).toBe(true));
            // Only process-updated rides /ws; every other event reaches clients through EventService.Watch.
            expect(messages.some(message => message.type === 'process-added')).toBe(false);
            expect(messages.filter(message => message.type === 'process-updated')).toContainEqual(
                expect.objectContaining({ process: expect.objectContaining({ id: 'topic', botControl: presentation('teams') }) }),
            );
            expect(JSON.stringify(messages)).not.toMatch(/controllerKey|externalThreadUrl/);
        } finally {
            socket.close();
            await new Promise<void>(resolve => socket.once('close', resolve));
        }
    });
});
