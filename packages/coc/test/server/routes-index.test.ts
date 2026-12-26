/**
 * Tests for server/routes/index.ts — registerAllRoutes()
 *
 * Verifies that:
 * - all route groups are registered into the routes array
 * - the function is a pure composition with no side-effects beyond registration
 */

import { Readable } from 'stream';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'fs/promises';
import * as path from 'path';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import type { Route } from '../../src/server/types';
import { registerAllRoutes } from '../../src/server/routes/index';
import { FrontRemoteServers } from '../../src/server/servers/front-remote-servers';
import type { RegisterRoutesOptions } from '../../src/server/routes/index';
import type { CreateTaskInput, ProcessStore } from '@plusplusoneplusplus/forge';
import { FrontMessaging } from '../../src/server/messaging/front-messaging';
import { DelegatedJobStore } from '../../src/server/delegation/delegated-job-store';
import { createMockProcessStore } from '../helpers/mock-process-store';
import { createTestDatabase } from '../helpers/test-database';
import type { SendToConversationRuntimeOptions } from '../../src/server/llm-tools/send-to-conversation-tool';
import { BackgroundScheduler } from '../../src/server/schedule/background-scheduler';

// ── Minimal stubs ─────────────────────────────────────────────────────────────

function makeStore(): ProcessStore {
    const db = createTestDatabase();
    return {
        getDatabase: () => db,
        addProcess: vi.fn(),
        updateProcess: vi.fn(),
        getProcess: vi.fn(),
        getAllProcesses: vi.fn().mockResolvedValue([]),
        removeProcess: vi.fn(),
        clearProcesses: vi.fn(),
        getWorkspaces: vi.fn().mockResolvedValue([]),
        registerWorkspace: vi.fn(),
        removeWorkspace: vi.fn(),
        updateWorkspace: vi.fn(),
        clearAllWorkspaces: vi.fn(),
        getStorageStats: vi.fn().mockResolvedValue({ totalProcesses: 0, totalWorkspaces: 0, storageSize: 0 }),
        onProcessOutput: vi.fn().mockReturnValue(() => {}),
        emitProcessOutput: vi.fn(),
        emitProcessComplete: vi.fn(),
        emitProcessEvent: vi.fn(),
    } as unknown as ProcessStore;
}

function makeBridge(): any {
    return {
        enqueue: vi.fn().mockResolvedValue('task-1'),
        getRepoExecutor: vi.fn(),
        createAggregateQueueFacade: vi.fn(),
        registerRepoId: vi.fn(),
        dispatchToRepo: vi.fn(),
        setResolveDefaultProvider: vi.fn(),
        setDreamRunExecutor: vi.fn(),
        setChatWorkspacePreparer: vi.fn(),
        findManagerForTask: vi.fn(),
        registry: {
            on: vi.fn(),
        },
        on: vi.fn(),
    };
}

function makeQueueFacade(): any {
    return {
        enqueue: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
        getTask: vi.fn(),
        getAll: vi.fn().mockReturnValue([]),
        getQueue: vi.fn(),
        getHistory: vi.fn(),
        getQueueStats: vi.fn(),
    };
}

function makeScheduleManager(): any {
    return {
        dispose: vi.fn(),
        getSchedules: vi.fn().mockReturnValue([]),
        addSchedule: vi.fn(),
        removeSchedule: vi.fn(),
        updateSchedule: vi.fn(),
    };
}

function makeQueuePersistence(): any {
    return {
        dispose: vi.fn(),
        loadState: vi.fn(),
        saveState: vi.fn(),
    };
}

function makeWsServer(): any {
    return {
        broadcastProcessEvent: vi.fn(),
        closeAll: vi.fn(),
    };
}

function fakeJsonReq(method: string, body: unknown): any {
    const buf = Buffer.from(JSON.stringify(body));
    const req = new Readable({ read() {} }) as any;
    req.push(buf);
    req.push(null);
    req.method = method;
    req.headers = { 'content-type': 'application/json', 'content-length': String(buf.length) };
    return req;
}

function fakeRes(): any {
    const res: any = {
        statusCode: 200,
        headers: {} as Record<string, string>,
        body: '',
        setHeader(name: string, value: string) {
            res.headers[name] = value;
        },
        writeHead(statusCode: number, headers?: Record<string, string>) {
            res.statusCode = statusCode;
            if (headers) Object.assign(res.headers, headers);
        },
        end(chunk?: string) {
            if (chunk) res.body += chunk;
        },
    };
    return res;
}

function makeOpts(overrides: Partial<RegisterRoutesOptions> = {}): RegisterRoutesOptions {
    const wsServer = makeWsServer();
    return {
        store: makeStore(),
        backgroundScheduler: new BackgroundScheduler(),
        bridge: makeBridge(),
        queueFacade: makeQueueFacade(),
        scheduleManager: makeScheduleManager(),
        dataDir: '/tmp/coc-test',
        configPath: undefined,
        globalWorkspaceRootPath: '/tmp/global',
        resolvedAiService: {} as any,
        getWsServer: () => wsServer,
        remoteServers: new FrontRemoteServers({ call: vi.fn(), configured: false }),
        queuePersistence: makeQueuePersistence(),
        runtimeConfigService: {
            onChange: vi.fn().mockReturnValue(() => {}),
            config: {
                codex: { enabled: false },
                claude: { enabled: false },
                defaultProvider: 'copilot',
                features: { autoAgentProviderRouting: false },
            },
        } as any,
        ...overrides,
    };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

const settle = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../src/server/delegation/hand-offs', () => ({ createHandOffs: () => ({ settle, front: {} }) }));

describe('registerAllRoutes', () => {

    it('publishes browser state before the socket exists and resolves the live broker later', async () => {
        let socket: any;
        let getRuntime!: Parameters<NonNullable<RegisterRoutesOptions['setBrowserControl']>>[0];
        let state!: Parameters<NonNullable<RegisterRoutesOptions['setBrowserControl']>>[1];
        const opts = makeOpts({ dataDir: tmpDir, getWsServer: () => socket,
            setBrowserControl: (get, value) => { getRuntime = get; state = value; } });
        (opts.runtimeConfigService!.config as any).browserControl = { enabled: false };
        const composition = registerAllRoutes([], opts);
        try {
            expect(state).toBeDefined();
            expect(getRuntime()).toBeUndefined();
            let enabled = () => false;
            let navigationApprovalEnabled = () => false;
            let humanTakeoverEnabled = () => true;
            let cursorOverlayEnabled = () => false;
            const broker = { setEnabledGetter: (get: () => boolean) => { enabled = get; },
                setNavigationApprovalEnabledGetter: (get: () => boolean) => { navigationApprovalEnabled = get; },
                setHumanTakeoverEnabledGetter: (get: () => boolean) => { humanTakeoverEnabled = get; },
                setCursorOverlayEnabledGetter: (get: () => boolean) => { cursorOverlayEnabled = get; },
                getEnabled: () => enabled(), execute: vi.fn() };
            socket = { ...makeWsServer(), browserControl: broker };
            expect(getRuntime()).toBe(broker);
            expect(broker.getEnabled()).toBe(false);
            (opts.runtimeConfigService!.config as any).browserControl.enabled = true;
            expect(broker.getEnabled()).toBe(true);
            // Absent navigationApprovalEnabled means the default-on gate.
            expect(navigationApprovalEnabled()).toBe(true);
            (opts.runtimeConfigService!.config as any).browserControl.navigationApprovalEnabled = false;
            expect(navigationApprovalEnabled()).toBe(false);
            // Absent cursorOverlayEnabled means the default-on overlay.
            expect(cursorOverlayEnabled()).toBe(true);
            (opts.runtimeConfigService!.config as any).browserControl.cursorOverlayEnabled = false;
            expect(cursorOverlayEnabled()).toBe(false);
            expect(humanTakeoverEnabled()).toBe(false);
            (opts.runtimeConfigService!.config as any).browserControl.humanTakeoverEnabled = true;
            expect(humanTakeoverEnabled()).toBe(true);
            expect(getRuntime()).toBe(broker);
        } finally {
            composition.releaseStore();
            composition.activeWorkspaceBackgroundRefresher.dispose();
            composition.agentProvidersQuotaCache?.dispose();
            composition.quotaPauseWatcher?.dispose();
        }
    });
    let tmpDir: string;

    beforeEach(async () => {
        tmpDir = path.resolve(`.routes-index-test-${randomUUID()}`);
        await fs.mkdir(tmpDir);
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it('binds queue execution to sandbox readiness without accepting a missing sandbox', async () => {
        const opts = makeOpts({ dataDir: tmpDir });
        registerAllRoutes([], opts);
        expect(opts.bridge.setChatWorkspacePreparer).toHaveBeenCalledOnce();
        const prepare = vi.mocked(opts.bridge.setChatWorkspacePreparer).mock.calls[0][0];
        await expect(prepare('ordinary-workspace')).resolves.toBeUndefined();
        await expect(prepare('sandbox-missing')).rejects.toMatchObject({ status: 410 });
    });

    it('publishes the shared conversation cancellation capability through tool runtime', async () => {
        const store = createMockProcessStore();
        await store.addProcess({
            id: 'fixture', type: 'chat', status: 'running', startTime: new Date(), promptPreview: 'test',
            metadata: { workspaceId: 'ws-fixture' },
        });
        const bridge = makeBridge();
        bridge.cancelProcess = vi.fn().mockResolvedValue(undefined);
        let runtime: SendToConversationRuntimeOptions | undefined;
        registerAllRoutes([], makeOpts({
            store, bridge, dataDir: tmpDir,
            setSendToConversationRuntime: value => { runtime = value; },
        }));
        expect(runtime?.cancelConversation).toBeTypeOf('function');
        expect(await runtime!.cancelConversation!('fixture', 'ws-fixture')).toEqual({
            processId: 'fixture', workspaceId: 'ws-fixture', cancelled: true, status: 'cancelled',
        });
        expect(bridge.cancelProcess).toHaveBeenCalledExactlyOnceWith('fixture');
        expect((await store.getProcess('fixture'))?.status).toBe('cancelled');
        expect(bridge.enqueue).not.toHaveBeenCalled();
    });

    it('registers only the routes that must stay HTTP', () => {
        const routes: Route[] = [];
        registerAllRoutes(routes, makeOpts());
        // Everything else is RPC: file bytes, admin export/import and the schedule webhook.
        expect(routes.map(r => `${r.method} ${String(r.pattern)}`)).toEqual(expect.arrayContaining([
            'GET /api/raw', 'GET /api/admin/export', 'POST /api/admin/import',
        ]));
        expect(routes.some(r => r.method === 'POST' && String(r.pattern).includes('fire'))).toBe(true);
    });

    it('gives the store back its own removal when the server closes', () => {
        const store = makeStore();
        const own = store.removeWorkspace;
        const { releaseStore } = registerAllRoutes([], makeOpts({ store, dataDir: tmpDir }));
        expect(store.removeWorkspace).not.toBe(own);
        releaseStore();
        expect(store.removeWorkspace).toBe(own);
    });

    it('restores outbound receipts before result recovery can schedule connector sends', async () => {
        let finishNotices!: () => void;
        const notices = vi.spyOn(FrontMessaging.prototype, 'restore').mockImplementation(() =>
            new Promise<void>(resolve => { finishNotices = resolve; }));
        settle.mockClear();
        registerAllRoutes([], makeOpts());
        expect(notices).toHaveBeenCalledOnce();
        expect(settle).not.toHaveBeenCalled();
        finishNotices();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(settle).toHaveBeenCalledOnce();
        expect(notices).toHaveBeenCalledOnce();
    });

    it('includes at minimum one route for each core area', () => {
        const routes: Route[] = [];
        registerAllRoutes(routes, makeOpts());

        const patterns = routes.map(r => (typeof r.pattern === 'string' ? r.pattern : r.pattern.toString()));

        // Processes are RPC-only (ChatService); no REST routes remain.
        expect(patterns.some(p => p.includes('/api/processes'))).toBe(false);
        // Schedules (nested under /api/workspaces/:id/schedules)
        expect(patterns.some(p => p.includes('schedules'))).toBe(true);
        // Task files and task generation are RPC-only (FileService, ChatService.CreateChat).
        expect(patterns.some(p => /\/tasks\/(generate|discover)/.test(p))).toBe(false);
        // Admin
        expect(patterns.some(p => p.includes('/api/admin'))).toBe(true);
        // Agent providers are RPC-only (ExtensionService providers); no REST routes remain.
        expect(patterns.some(p => p.includes('/api/agent-providers'))).toBe(false);
        // Logs are RPC-only (ServerService.WatchLogs).
        expect(patterns.some(p => p.includes('/api/logs'))).toBe(false);
        // Remote servers are RPC-only (ServerService); no REST routes remain.
        expect(patterns.some(p => p.includes('/api/servers'))).toBe(false);
        // Terminals are RPC-only (ServerService); the WebSocket stays.
        expect(patterns.some(p => p.includes('/terminals'))).toBe(false);
        // Memory config was removed.
        expect(patterns.some(p => p.includes('/api/memory'))).toBe(false);
    });

    it('passes configured Dreams provider, model, and timeout into Dream run tasks', async () => {
        await fs.mkdir(path.join(tmpDir, 'repos', 'ws-dream'), { recursive: true });
        await fs.writeFile(
            path.join(tmpDir, 'repos', 'ws-dream', 'preferences.json'),
            JSON.stringify({ dreams: { enabled: true } }),
            'utf-8',
        );

        const routes: Route[] = [];
        const bridge = makeBridge();
        const store = makeStore();
        vi.mocked(store.getWorkspaces).mockResolvedValue([{ id: 'ws-dream', rootPath: '/repo/ws-dream' } as any]);
        const result = registerAllRoutes(routes, makeOpts({
            dataDir: tmpDir,
            store,
            bridge,
            runtimeConfigService: {
                onChange: vi.fn().mockReturnValue(() => {}),
                config: {
                    dreams: {
                        enabled: true,
                        provider: 'claude',
                        model: 'claude-sonnet-4.6',
                        timeoutMs: 1_800_000,
                        minIdleMs: 60_000,
                    },
                    defaultProvider: 'copilot',
                    codex: { enabled: false },
                    claude: { enabled: true },
                },
            } as any,
        }));

        await result.dreamsFront.queries!['dreams-enqueue']({ repo: 'ws-dream', manual: true });

        expect(bridge.enqueue).toHaveBeenCalledOnce();
        const input = bridge.enqueue.mock.calls[0][0];
        expect(input).toMatchObject({
            type: 'dream-run',
            repoId: 'ws-dream',
            payload: {
                kind: 'dream-run',
                workspaceId: 'ws-dream',
                trigger: 'manual',
                provider: 'claude',
                model: 'claude-sonnet-4.6',
                timeoutMs: 1_800_000,
            },
            config: {
                model: 'claude-sonnet-4.6',
                timeoutMs: 1_800_000,
            },
        });
    });
});
