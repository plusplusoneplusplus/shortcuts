import { registerChatSettingsTestRoutes } from '../helpers/chat-settings-routes';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatActions } from '../../../src/server/processes/chat-actions';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore, type AIProcess, type QueuedTask } from '@plusplusoneplusplus/forge';
import { GitOpsStore } from '@plusplusoneplusplus/coc-native';
import type { BotControlSource } from '@plusplusoneplusplus/forge/ai';
import { createRouter } from '../../../src/server/shared/router';
import type { ApiRouteContext } from '../../../src/server/routes/api-shared';
import type { Route } from '../../../src/server/types';
import { createBotControlMetadata } from '../../../src/server/messaging/bot-control-metadata';
import { processOperationAdmission } from '../../../src/server/processes/process-operation-admission';
import { registerChatReadTestRoutes } from '../../helpers/chat-read-routes';

describe('changes to a chat that a bot controls', () => {
    let dir: string;
    let store: SqliteProcessStore;
    let enabled: boolean;
    let baseUrl: string;
    const servers: http.Server[] = [];
    const tasks = new Map<string, QueuedTask>();

    async function serve(getEnabled?: () => boolean): Promise<string> {
        const routes: Route[] = [];
        const getLiveFeatureFlags: ApiRouteContext['getLiveFeatureFlags'] = getEnabled && (() => ({
            kustoEnabled: false,
            defaultChatStyle: 'default', botManagedConversationsEnabled: getEnabled(),
        }));
        {
            const readCtx: ApiRouteContext = {
            routes, store, dataDir: dir, gitOpsStore: new GitOpsStore({ dataDir: dir }),
            bridge: {
                executeFollowUp: vi.fn(async () => {}),
                isSessionAlive: vi.fn(async () => false),
                getTask: id => tasks.get(id),
                cancelProcess: vi.fn(async () => {}),
            },
            getLiveFeatureFlags,
        };
            registerChatReadTestRoutes(readCtx.routes, readCtx);
        }
        registerChatSettingsTestRoutes(routes, ({
            routes, store, dataDir: dir, gitOpsStore: new GitOpsStore({ dataDir: dir }),
            bridge: {
                executeFollowUp: vi.fn(async () => {}),
                isSessionAlive: vi.fn(async () => false),
                getTask: id => tasks.get(id),
                cancelProcess: vi.fn(async () => {}),
            },
            getLiveFeatureFlags,
        }) as any);
        const server = http.createServer(createRouter({ routes, spaHtml: '' }));
        servers.push(server);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing test server address');
        return `http://127.0.0.1:${address.port}`;
    }

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-bot-reads-'));
        store = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
        enabled = true;
        tasks.clear();
        baseUrl = await serve(() => enabled);
    });

    afterEach(async () => {
        await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) =>
            server.close(error => error ? reject(error) : resolve()))));
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
        vi.restoreAllMocks();
    });

    async function add(source?: BotControlSource, extras: Partial<AIProcess> = {}): Promise<AIProcess> {
        const process: AIProcess = {
            id: 'managed', type: 'chat', status: 'completed', promptPreview: 'A conversation',
            fullPrompt: 'A conversation', startTime: new Date('2026-01-01T00:00:00Z'),
            metadata: {
                type: 'chat', workspaceId: 'ws-first', provider: 'codex',
                ...(source ? { botControl: createBotControlMetadata(source) } : {}),
            },
            ...extras,
        };
        await store.addProcess(process);
        return process;
    }

    function request(route: string, method = 'GET', body?: unknown, origin = baseUrl) {
        return fetch(origin + route, {
            method, headers: { 'Content-Type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    }

    it.each([
        { botControl: createBotControlMetadata('whatsapp') },
        { metadata: { type: 'chat', botControl: createBotControlMetadata('whatsapp') } },
        { metadataPatch: { set: { botControl: createBotControlMetadata('whatsapp') } } },
        { metadataPatch: { unset: ['botControl'] } },
    ])('rejects public mutation or release %# without changing ownership', async body => {
        await add('teams');
        enabled = false;
        const response = await request('/api/processes/managed', 'PATCH', body);
        expect(response.status).toBe(400);
        expect((await store.getProcess('managed'))?.metadata?.botControl).toEqual(createBotControlMetadata('teams'));
    });

    it('preserves control and workspace on full metadata replacement and ordinary patching', async () => {
        await add('teams');
        for (const body of [
            { metadataPatch: { set: { provider: 'codex', model: 'test-model' } } },
            { metadataPatch: { set: { customField: 'safe-value' } } },
            { customTitle: 'Renamed conversation' },
        ]) {
            const response = await request('/api/processes/managed', 'PATCH', body);
            expect(response.status).toBe(200);
            const saved = await store.getProcess('managed');
            expect(saved?.metadata?.botControl).toEqual(createBotControlMetadata('teams'));
            expect(saved?.metadata?.workspaceId).toBe('ws-first');
        }
    });

    it.each([
        { metadata: { type: 'chat', workspaceId: 'ws-second' } },
        { metadataPatch: { set: { workspaceId: 'ws-second' } } },
        { metadata: null },
    ])('rejects managed workspace changes %#', async body => {
        await add('teams');
        expect((await request('/api/processes/managed', 'PATCH', body)).status).toBe(400);
        expect((await store.getProcess('managed'))?.metadata?.workspaceId).toBe('ws-first');
    });

    it('rereads ownership under admission after a concurrent authoritative claim', async () => {
        await add();
        let release!: () => void;
        let entered!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; });
        const ready = new Promise<void>(resolve => { entered = resolve; });
        const claim = processOperationAdmission.runExclusive('managed', async () => {
            entered();
            await wait;
            const current = await store.getProcess('managed');
            await store.updateProcess('managed', {
                metadata: { ...current!.metadata!, botControl: createBotControlMetadata('teams') },
            }, current!.metadata);
        });
        await ready;
        const observed = new Promise<void>(resolve => {
            const original = store.getProcess.bind(store);
            vi.spyOn(store, 'getProcess').mockImplementation(async (...args) => {
                const result = await original(...args);
                resolve();
                return result;
            });
        });
        const patch = request('/api/processes/queue_managed', 'PATCH', { metadataPatch: { set: { model: 'test-model' } } });
        await observed;
        release();
        await claim;
        expect((await patch).status).toBe(200);
        expect((await store.getProcess('managed'))?.metadata?.botControl).toEqual(createBotControlMetadata('teams'));
    });

    it('cancels without releasing control and keeps forks unattributed', async () => {
        await add('teams', { status: 'running' });
        expect((await request('/api/processes/managed/cancel', 'POST')).status).toBe(200);
        const fork = await createChatActions({ store }).fork('managed');
        expect(fork).not.toHaveProperty('botControl');
        expect(fork.metadata).not.toHaveProperty('botControl');
        expect((await store.getProcess('managed'))?.metadata?.botControl).toEqual(createBotControlMetadata('teams'));
    });

    it('propagates failed metadata persistence without losing ownership', async () => {
        await add('teams');
        store.getDatabase().exec(`
            CREATE TRIGGER reject_public_patch BEFORE UPDATE ON processes
            WHEN NEW.id = 'managed'
            BEGIN SELECT RAISE(ABORT, 'test write failure'); END;
        `);
        const response = await request('/api/processes/managed', 'PATCH', { metadataPatch: { set: { model: 'test-model' } } });
        expect(response.status).toBe(500);
        expect((await store.getProcess('managed'))?.metadata?.botControl).toEqual(createBotControlMetadata('teams'));
        store.getDatabase().exec('DROP TRIGGER reject_public_patch');
        expect((await request('/api/processes/managed', 'PATCH', { customTitle: 'Retry' })).status).toBe(200);
    });
});
