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
import { CodaStore } from '../../src/server/sentinel-coda/coda-store';
import { ScrubberScheduler } from '../../src/server/sentinel-coda/scrubber-scheduler';
import type { CodaRunService } from '../../src/server/sentinel-coda/coda-runs';
import { SentinelTodoStore } from '../../src/server/sentinel-todos/sentinel-todo-store';
import * as fs from 'fs/promises';
import * as path from 'path';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import type { Route } from '../../src/server/types';
import { registerAllRoutes } from '../../src/server/routes/index';
import type { RegisterRoutesOptions } from '../../src/server/routes/index';
import type { CreateTaskInput, ProcessStore } from '@plusplusoneplusplus/forge';
import { SqliteProcessStore, toQueueProcessId } from '@plusplusoneplusplus/forge';
import type { SentinelTodoService } from '../../src/server/sentinel-todos/sentinel-todo-service';
import type { InboundTeamsMessage } from '@plusplusoneplusplus/coc-connector/teams';
import { TeamsMessagingManager } from '../../src/server/messaging/teams-messaging-manager';
import { WhatsAppMessagingManager } from '../../src/server/messaging/whatsapp-messaging-manager';
import { SentinelMirrorService } from '../../src/server/messaging/sentinel-mirror-service';
import { MessagingJobNotices } from '../../src/server/messaging/job-notices';
import { DelegatedJobResults } from '../../src/server/delegation/delegated-job-results';
import { RemoteDelegationResults } from '../../src/server/delegation/remote-delegation-results';
import { DelegatedJobStore } from '../../src/server/delegation/delegated-job-store';
import { TeamsChannelBindings } from '../../src/server/messaging/teams-channel-binding';
import { createMockProcessStore } from '../helpers/mock-process-store';
import { createTestDatabase } from '../helpers/test-database';
import type { SendToConversationRuntimeOptions } from '../../src/server/llm-tools/send-to-conversation-tool';
import { DEFAULT_CONFIG, mergeConfig } from '../../src/config';
import { SentinelRefrainStore } from '../../src/server/sentinel-refrains/refrain-store';
import type { SentinelRefrainService } from '../../src/server/sentinel-refrains/refrain-service';
import { SentinelJobScheduler } from '../../src/server/sentinel-refrains/job-scheduler';
import * as reactionLaunch from '../../src/server/messaging/teams-reaction-launch';
import * as reactionExecution from '../../src/server/messaging/teams-reaction-execution';
import * as reactionRuntime from '../../src/server/messaging/teams-reaction-runtime';
import * as reactionReply from '../../src/server/messaging/teams-reaction-reply';
import * as reactionOutcome from '../../src/server/messaging/teams-reaction-outcome';
import * as ownCommandsRuntime from '../../src/server/messaging/teams-ic3-own-commands-runtime';
import { createDecisionService } from '../../src/server/decisions/decision-service';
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

function findRoute(routes: Route[], method: string, url: string): { route: Route; match?: RegExpMatchArray } | undefined {
    for (const route of routes) {
        if (route.method !== method) continue;
        if (typeof route.pattern === 'string') {
            if (route.pattern === url) return { route };
        } else {
            const match = url.match(route.pattern);
            if (match) return { route, match };
        }
    }
    return undefined;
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
        tokenTtlMs: undefined,
        globalWorkspaceRootPath: '/tmp/global',
        resolvedAiService: {} as any,
        getWsServer: () => wsServer,
        queuePersistence: makeQueuePersistence(),
        notesSearchService: { search: vi.fn() } as any,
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

async function bindTeamsSentinel(dataDir: string, store: ProcessStore, workspaceId: string, processId: string): Promise<void> {
    await new TeamsChannelBindings(dataDir, store).bind(
        { accountKey: 'account', teamId: 'team', channelId: 'channel' }, workspaceId, processId);
    vi.spyOn(TeamsMessagingManager.prototype, 'getStatus').mockReturnValue({
        enabled: true, status: 'connected', teamId: 'team', channelId: 'channel',
        botName: 'CoC', error: null, serverUrl: null, authStatus: null,
    });
    vi.spyOn(TeamsMessagingManager.prototype, 'getMirrorAccountKey').mockReturnValue('account');
}

// ── Tests ─────────────────────────────────────────────────────────────────────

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
            let framesEnabled = () => false;
            let richPasteEnabled = () => false;
            let backgroundEnabled = () => false;
            let navigationApprovalEnabled = () => false;
            let humanTakeoverEnabled = () => true;
            let cursorOverlayEnabled = () => false;
            const broker = { setEnabledGetter: (get: () => boolean) => { enabled = get; },
                setFramesEnabledGetter: (get: () => boolean) => { framesEnabled = get; },
                setRichPasteEnabledGetter: (get: () => boolean) => { richPasteEnabled = get; },
                setBackgroundEnabledGetter: (get: () => boolean) => { backgroundEnabled = get; },
                setNavigationApprovalEnabledGetter: (get: () => boolean) => { navigationApprovalEnabled = get; },
                setHumanTakeoverEnabledGetter: (get: () => boolean) => { humanTakeoverEnabled = get; },
                setCursorOverlayEnabledGetter: (get: () => boolean) => { cursorOverlayEnabled = get; },
                getEnabled: () => enabled(), execute: vi.fn() };
            socket = { ...makeWsServer(), browserControl: broker };
            expect(getRuntime()).toBe(broker);
            expect(broker.getEnabled()).toBe(false);
            (opts.runtimeConfigService!.config as any).browserControl.enabled = true;
            expect(broker.getEnabled()).toBe(true);
            // Absent frame, rich paste and background values mean their default-on policies.
            expect(framesEnabled()).toBe(true);
            expect(richPasteEnabled()).toBe(true);
            expect(backgroundEnabled()).toBe(true);
            // Saved false keeps each one off.
            (opts.runtimeConfigService!.config as any).browserControl.framesEnabled = false;
            expect(framesEnabled()).toBe(false);
            (opts.runtimeConfigService!.config as any).browserControl.richPasteEnabled = false;
            expect(richPasteEnabled()).toBe(false);
            (opts.runtimeConfigService!.config as any).browserControl.backgroundEnabled = false;
            expect(backgroundEnabled()).toBe(false);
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
            composition.whatsappMessagingManager.dispose();
            composition.teamsMessagingManager.dispose();
            composition.autoPullManager.dispose();
            composition.workItemGitHubPullPoller.dispose();
            composition.workItemAzureBoardsPullPoller.dispose();
            composition.activeWorkspaceBackgroundRefresher.dispose();
            composition.dreamIdleScheduler.dispose();
            composition.repoTreeService.dispose();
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

    describe('Teams reaction composition', () => {
        let composition: ReturnType<typeof registerAllRoutes> | undefined;
        const source = {
            account: { tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', userId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' },
            chatId: '19:source@thread.v2', messageId: 'target', region: 'amer' as const,
            verifyAccess: async () => {},
        };
        const result = {
            admitted: true as const, requestId: 'teams-reaction-fixture',
            conversationId: source.chatId, messageId: source.messageId,
            workspaceId: 'workspace-task', processId: 'queue_teams-reaction-fixture',
            workingDirectory: path.resolve('workspace-task'),
            status: 'completed' as const, sourceText: '> Quoted parent\nDelegate this task',
        };
        function ports() {
            const execution = {
                run: vi.fn<ReturnType<typeof reactionExecution.createTeamsReactionExecution>['run']>(),
                dispose: vi.fn(),
            };
            const runtime = {
                getStatus: () => ({ state: 'disabled' as const, trouter: { state: 'disabled' as const, error: null } }),
                dispose: vi.fn(async () => {}),
            };
            const launch = vi.spyOn(reactionLaunch, 'createTeamsReactionLaunch');
            const coordinator = vi.spyOn(reactionExecution, 'createTeamsReactionExecution').mockReturnValue(execution);
            const factory = vi.spyOn(reactionRuntime, 'createTeamsReactionRuntime').mockReturnValue(runtime);
            const send = vi.spyOn(reactionReply, 'sendTeamsReactionResult').mockResolvedValue(undefined);
            const opts = makeOpts({
                dataDir: tmpDir, getLocalBaseUrl: vi.fn(() => 'http://127.0.0.1:4000'),
                decisionService: createDecisionService(undefined),
            });
            composition = registerAllRoutes([], opts);
            return { opts, launch, coordinator, factory, execution, runtime, send,
                onResult: factory.mock.calls[0][0].onResult };
        }
        afterEach(async () => {
            if (!composition) return;
            await composition.teamsReactions?.dispose().catch(() => {});
            await composition.teamsIc3OwnCommands?.dispose();
            composition.whatsappMessagingManager.dispose();
            composition.teamsMessagingManager.dispose();
            composition.autoPullManager.dispose();
            composition.workItemGitHubPullPoller.dispose();
            composition.workItemAzureBoardsPullPoller.dispose();
            composition.activeWorkspaceBackgroundRefresher.dispose();
            composition.dreamIdleScheduler.dispose();
            composition.repoTreeService.dispose();
            composition.agentProvidersQuotaCache?.dispose();
            composition.quotaPauseWatcher?.dispose();
            composition = undefined;
        });

        it('owns one coordinator over the ordinary queue and passes live config without changing defaults', () => {
            const { opts, launch, coordinator, factory, execution } = ports();
            expect(launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
                bridge: opts.bridge, store: opts.store, state: expect.any(Object), dataDir: tmpDir,
                getDefaultProvider: expect.any(Function), resolveDefaultProvider: expect.any(Function),
                getEffortTiersForProvider: expect.any(Function), validateProvider: expect.any(Function),
            }), tmpDir, expect.any(Function));
            const getConfig = launch.mock.calls[0][2];
            expect(getConfig()).toBe(opts.runtimeConfigService!.config);
            expect(coordinator).toHaveBeenCalledExactlyOnceWith({
                queue: opts.queueFacade, launch: expect.any(Function),
            });
            expect(factory).toHaveBeenCalledExactlyOnceWith({
                config: opts.runtimeConfigService, teams: composition!.teamsMessagingManager,
                store: opts.store, dataDir: tmpDir, execution, onResult: expect.any(Function),
                decisionService: opts.decisionService,
                routes: expect.any(Array),
            });
            expect(getConfig().features?.teamsReactionDelegation).toBeUndefined();
            expect(opts.runtimeConfigService!.config.defaultProvider).toBe('copilot');
            expect(execution.run).not.toHaveBeenCalled();
        });

        it('shares the server decision service across both native runtimes regardless of the system_one flag', () => {
            const mention = vi.spyOn(ownCommandsRuntime, 'createTeamsIc3OwnCommandsRuntime');
            const { opts, factory } = ports();
            expect(mention).toHaveBeenCalledOnce();
            expect(mention.mock.calls[0][0].decisionService).toBe(opts.decisionService);
            expect(factory.mock.calls[0][0].decisionService).toBe(opts.decisionService);
            expect(opts.runtimeConfigService!.config.features.llmToolSystemOne).toBeUndefined();
        });

        it('does not construct a reaction coordinator or connection without live configuration', () => {
            const factory = vi.spyOn(reactionRuntime, 'createTeamsReactionRuntime');
            const coordinator = vi.spyOn(reactionExecution, 'createTeamsReactionExecution');
            composition = registerAllRoutes([], makeOpts({ dataDir: tmpDir, runtimeConfigService: undefined }));
            expect(composition.teamsReactions).toBeUndefined();
            expect(factory).not.toHaveBeenCalled();
            expect(coordinator).not.toHaveBeenCalled();
        });

        it.each([
            ['completed', 'rejected'], ['failed', 'rejected'], ['cancelled', 'rejected'],
        ] as const)('delivers %s execution without a valid report as %s', async (status, outcome) => {
            const { onResult, send } = ports();
            const signal = new AbortController().signal;
            await onResult({ ...result, status }, source, signal);
            expect(send).toHaveBeenCalledExactlyOnceWith(source, {
                sourceText: result.sourceText,
                result: { kind: 'task', outcome },
            }, signal);
        });

        it('keeps job ownership in outcome verification and excludes addresses from delivery', async () => {
            const { onResult, opts, send } = ports();
            vi.mocked(opts.getLocalBaseUrl!).mockReturnValue('http://127.0.0.1:43210');
            const signal = new AbortController().signal;
            await onResult({ ...result, sourceText: 'Use https://untrusted.invalid', workspaceId: 'workspace-other',
                requestId: 'teams-reaction-other', processId: 'queue_teams-reaction-other' }, source, signal);
            expect(send).toHaveBeenCalledExactlyOnceWith(source, {
                sourceText: 'Use https://untrusted.invalid', result: { kind: 'task', outcome: 'rejected' },
            }, signal);
            expect(opts.getLocalBaseUrl).not.toHaveBeenCalled();
        });

        it('passes request-owned policy refusal to compact result delivery without treating it as success', async () => {
            const outcome = vi.spyOn(reactionOutcome, 'resolveTeamsReactionOutcome')
                .mockResolvedValue({ kind: 'approval', outcome: 'rejected' });
            const { onResult, opts, send } = ports();
            const signal = new AbortController().signal;
            await onResult(result, source, signal);
            expect(outcome).toHaveBeenCalledExactlyOnceWith(opts.store, result, signal);
            expect(send).toHaveBeenCalledExactlyOnceWith(source, expect.objectContaining({
                result: { kind: 'approval', outcome: 'rejected' },
            }), signal);
        });

        it('does not deliver or retry after outcome evidence cannot be read', async () => {
            const error = new Error('Evidence unavailable');
            const outcome = vi.spyOn(reactionOutcome, 'resolveTeamsReactionOutcome').mockRejectedValue(error);
            const { onResult, send } = ports();
            await expect(onResult(result, source, new AbortController().signal)).rejects.toBe(error);
            expect(outcome).toHaveBeenCalledOnce();
            expect(send).not.toHaveBeenCalled();
        });

        it.each([
            ['approval', 'rejected', 'rejected'], ['task', 'rejected', 'rejected'],
            ['approval', 'done', 'done'], ['task', 'done', 'done'],
        ] as const)('classifies the owned final %s/%s report through the production handler', async (kind, outcome, expected) => {
            const { onResult, opts, send } = ports();
            vi.mocked(opts.store.getProcess).mockResolvedValue({
                id: result.processId, type: 'chat', status: 'completed', promptPreview: 'Delegated task',
                fullPrompt: 'Delegated task', startTime: new Date(),
                metadata: { workspaceId: result.workspaceId, queueTaskId: result.requestId, mode: 'ask' },
                conversationTurns: [
                    { role: 'user', content: 'Delegated task', relayRequestId: result.requestId,
                        timestamp: new Date(), turnIndex: 0, timeline: [] },
                    { role: 'assistant', content: '```teams-delegation-result\n'
                        + JSON.stringify({ requestId: result.requestId, kind, outcome }) + '\n```',
                        timestamp: new Date(), turnIndex: 1, timeline: [] },
                ],
            });
            const signal = new AbortController().signal;
            await onResult(result, source, signal);
            expect(send).toHaveBeenCalledExactlyOnceWith(source, expect.objectContaining({
                result: { kind, outcome: expected },
            }), signal);
        });

        it('delivers without a dashboard address', async () => {
            const { onResult, opts, send } = ports();
            vi.mocked(opts.getLocalBaseUrl!).mockReturnValue(undefined);
            await onResult(result, source, new AbortController().signal);
            expect(send).toHaveBeenCalledOnce();
            expect(opts.getLocalBaseUrl).not.toHaveBeenCalled();
        });

        it('revokes delivery before outcome resolution when the account lifetime ended', async () => {
            const { onResult, opts, send } = ports();
            const controller = new AbortController();
            controller.abort(new Error('Registration ended'));
            await expect(onResult(result, source, controller.signal)).rejects.toBe(controller.signal.reason);
            expect(opts.getLocalBaseUrl).not.toHaveBeenCalled();
            expect(send).not.toHaveBeenCalled();
        });

        it('propagates uncertain delivery without retrying the combined operation', async () => {
            const { onResult, send } = ports();
            const error = new Error('Unknown send outcome');
            send.mockRejectedValue(error);
            await expect(onResult(result, source, new AbortController().signal)).rejects.toBe(error);
            expect(send).toHaveBeenCalledOnce();
        });

        it.each([false, true])('drains native observers before disposing the shared coordinator, including shutdown failure (%s)', async fails => {
            const { runtime, execution } = ports();
            let finish!: () => void;
            const error = new Error('Shutdown failed');
            runtime.dispose.mockImplementation(() => new Promise<void>((resolve, reject) => {
                finish = () => fails ? reject(error) : resolve();
            }));
            const stopping = composition!.teamsReactions!.dispose();
            const checked = fails ? expect(stopping).rejects.toBe(error) : expect(stopping).resolves.toBeUndefined();
            expect(composition!.teamsReactions!.dispose()).toBe(stopping);
            expect(execution.dispose).not.toHaveBeenCalled();
            finish();
            await checked;
            expect(runtime.dispose).toHaveBeenCalledOnce();
            expect(execution.dispose).toHaveBeenCalledOnce();
        });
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

    it('routes messages from different senders and threads to the bound Sentinel', async () => {
        const store = createMockProcessStore();
        vi.mocked(store.getWorkspaces).mockResolvedValue([
            { id: 'ws-bound', name: 'Bound', rootPath: tmpDir },
            { id: 'ws-other', name: 'Other', rootPath: tmpDir },
        ]);
        await store.addProcess({
            id: 'sentinel', type: 'chat', status: 'completed', startTime: new Date(),
            metadata: { workspaceId: 'ws-bound', mode: 'sentinel' },
        });
        await bindTeamsSentinel(tmpDir, store, 'ws-bound', 'sentinel');
        const bridge = makeBridge();
        bridge.enqueue.mockImplementation(async (input: CreateTaskInput) => input.id);

        let inbound: Parameters<TeamsMessagingManager['setMessageHandler']>[0] | undefined;
        vi.spyOn(TeamsMessagingManager.prototype, 'setMessageHandler').mockImplementation(handler => {
            inbound = handler;
        });
        const send = vi.spyOn(TeamsMessagingManager.prototype, 'sendMessage').mockResolvedValue('reply-id');
        const opts = makeOpts({ store, bridge, dataDir: tmpDir });
        registerAllRoutes([], opts);
        expect(inbound).toBeDefined();

        const message = (text: string, senderAadId: string, messageId: string): InboundTeamsMessage =>
            ({ text, senderAadId, messageId, channelId: 'channel' });
        await inbound!(message('how many outgoing commits?', 'sender-first', 'message-1'), () => {});
        await inbound!(message('/select repo 2', 'sender-second', 'message-2'), () => {});
        await inbound!({ ...message('check the build', 'sender-second', 'message-3'),
            replyToMessageId: 'other-thread' }, () => {});

        expect(bridge.enqueue).toHaveBeenCalledTimes(2);
        for (const [index, prompt] of [
            [0, 'how many outgoing commits?'],
            [1, 'check the build'],
        ] as const) {
            const input = bridge.enqueue.mock.calls[index][0] as CreateTaskInput;
            expect(input).toMatchObject({
                type: 'chat', repoId: 'ws-bound', processId: 'sentinel', priority: 'normal',
                payload: { kind: 'chat', mode: 'ask', processId: 'sentinel', prompt, workspaceId: 'ws-bound',
                    relayRequestId: expect.any(String) },
            });
            expect(input.id).toEqual(expect.any(String));
        }
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0][0]).toContain('Unknown command');
    });

    it.each([undefined, true, false])('resolves Teams relay admission from partial live config (%s)', async relayEnabled => {
        const store = createMockProcessStore();
        vi.mocked(store.getWorkspaces).mockResolvedValue([
            { id: 'ws-bound', name: 'Bound', rootPath: tmpDir },
        ]);
        await store.addProcess({ id: 'sentinel', type: 'chat', status: 'completed', startTime: new Date(),
            metadata: { workspaceId: 'ws-bound', mode: 'sentinel' } });
        await bindTeamsSentinel(tmpDir, store, 'ws-bound', 'sentinel');
        const bridge = makeBridge();
        bridge.enqueue.mockImplementation(async (input: CreateTaskInput) => input.id);
        const opts = makeOpts({ store, bridge, dataDir: tmpDir });
        Object.assign(opts.runtimeConfigService!.config, {
            defaultProvider: 'codex',
            codex: { enabled: true },
            features: relayEnabled === undefined ? {} : { teamsAiAnswerRelay: relayEnabled },
            models: { providers: { codex: {
                effortTiers: { medium: { model: 'custom-medium', reasoningEffort: 'high' } },
            } } },
        });

        let inbound: Parameters<TeamsMessagingManager['setMessageHandler']>[0] | undefined;
        vi.spyOn(TeamsMessagingManager.prototype, 'setMessageHandler').mockImplementation(handler => {
            inbound = handler;
        });
        const send = vi.spyOn(TeamsMessagingManager.prototype, 'sendMessage').mockResolvedValue('reply-id');
        registerAllRoutes([], opts);

        await inbound!({
            text: 'relay question', senderAadId: 'sender-a', messageId: 'message-1', channelId: 'channel',
        }, () => {});

        if (relayEnabled === false) {
            expect(bridge.enqueue).not.toHaveBeenCalled();
            expect(send.mock.calls[0][0]).toContain('Teams answer relay is unavailable');
            await expect(fs.access(path.join(tmpDir, 'repos', 'ws-bound', 'teams-answer-relay'))).rejects.toThrow();
        } else {
            expect(bridge.enqueue).toHaveBeenCalledOnce();
            const input = bridge.enqueue.mock.calls[0][0] as CreateTaskInput;
            expect(input).toMatchObject({
                type: 'chat', repoId: 'ws-bound', processId: 'sentinel',
                payload: { kind: 'chat', mode: 'ask', processId: 'sentinel', prompt: 'relay question',
                    workspaceId: 'ws-bound', relayRequestId: expect.any(String) },
            });
            expect(input.id).toEqual(expect.any(String));
            const receipts = await fs.readdir(path.join(tmpDir, 'repos', 'ws-bound', 'teams-answer-relay'));
            expect(receipts).toHaveLength(1);
            await inbound!({
                text: 'relay question', senderAadId: 'sender-a', messageId: 'message-1', channelId: 'channel',
            }, () => {});
            expect(bridge.enqueue).toHaveBeenCalledOnce();
        }
    });

    it('populates the routes array with a large set of routes', () => {
        const routes: Route[] = [];
        registerAllRoutes(routes, makeOpts());
        // There should be many routes registered (well over 30)
        expect(routes.length).toBeGreaterThan(30);
    });

    it.each([
        [undefined, 'ENTRY_NOT_FOUND'],
        [true, 'ENTRY_NOT_FOUND'],
        [false, 'EXPLORER_DELETE_DISABLED'],
    ] as const)('gates Explorer deletion on live features.explorerDelete (%s)', async (explorerDelete, code) => {
        const routes: Route[] = [];
        const opts = makeOpts();
        if (explorerDelete !== undefined) Object.assign(opts.runtimeConfigService!.config.features, { explorerDelete });
        registerAllRoutes(routes, opts);
        const found = findRoute(routes, 'DELETE', '/api/repos/missing-workspace/entry')!;
        const res = fakeRes();
        await found.route.handler({ url: '/api/repos/missing-workspace/entry?path=a.txt' } as any, res, found.match);
        // An unknown workspace never reaches deletion; only the gate decides the code.
        expect(res.statusCode).toBe(404);
        expect(JSON.parse(res.body)).toMatchObject({ code, partial: false, removedEntries: 0 });
    });

    it.each([true, false])('subscribes messaging workers to queue lifecycle events with mirror projections (%s)', async hasMirrorProjections => {
        const queueFacade = makeQueueFacade();
        const store = makeStore();
        if (hasMirrorProjections) {
            store.getProcessOwnerProjection = vi.fn().mockResolvedValue(undefined);
            store.hasRelayRequestAdmission = vi.fn().mockResolvedValue(false);
            store.hasRelayReceiptTurn = vi.fn().mockResolvedValue(false);
            store.getRelayRequestProjection = vi.fn().mockResolvedValue({ found: false, pending: false, closed: false });
        }
        const start = vi.spyOn(SentinelMirrorService.prototype, 'start');
        const dispose = vi.spyOn(SentinelMirrorService.prototype, 'dispose');
        const shutdown = vi.spyOn(WhatsAppMessagingManager.prototype, 'setDisposeHandler');
        const opts = makeOpts({ queueFacade, store, dataDir: tmpDir });
        registerAllRoutes([], opts);

        try {
            expect(queueFacade.on.mock.calls.map(([event]: [string]) => event)).toEqual([
                'taskCompleted', 'taskFailed', 'taskCancelled',
                'taskAdded', 'taskStarted',
                'taskCompleted', 'taskFailed', 'taskCancelled',
                'taskCompleted', 'taskFailed', 'taskCancelled',
                'ralphSessionComplete',
                // Destination remote result capture and its private whole-session recorder.
                'taskCompleted', 'taskFailed', 'taskCancelled',
                'ralphSessionComplete',
                'taskCompleted', 'taskFailed', 'taskCancelled',
                'ralphSessionComplete',
                'taskCompleted', 'taskFailed', 'taskCancelled',
                // Teams IC3 own-command replies, subscribed even while the feature is off.
                'taskCompleted', 'taskFailed', 'taskCancelled',
                // One server-owned reaction coordinator survives native reconfiguration.
                'taskCompleted', 'taskFailed', 'taskCancelled',
                'taskCompleted', 'taskFailed', 'taskCancelled',
                ...(hasMirrorProjections ? ['taskCompleted', 'taskFailed', 'taskCancelled'] : []),
            ]);
            expect(start).toHaveBeenCalledTimes(hasMirrorProjections ? 1 : 0);
            expect(opts.runtimeConfigService?.onChange).toHaveBeenCalledWith(expect.any(Function));
        } finally {
            shutdown.mock.calls[0][0]();
            await Promise.resolve();
        }
        expect(dispose).toHaveBeenCalledTimes(hasMirrorProjections ? 1 : 0);
    });

    it('restores outbound receipts before result recovery can schedule connector sends', async () => {
        let finishNotices!: () => void;
        const notices = vi.spyOn(MessagingJobNotices.prototype, 'restore').mockImplementation(() =>
            new Promise<void>(resolve => { finishNotices = resolve; }));
        const results = vi.spyOn(DelegatedJobResults.prototype, 'restore').mockResolvedValue(undefined);
        // Destination-only capture never schedules connector sends; keep its private recorder out of this count.
        vi.spyOn(RemoteDelegationResults.prototype, 'restore').mockResolvedValue(undefined);
        registerAllRoutes([], makeOpts());
        expect(notices).toHaveBeenCalledOnce();
        expect(results).not.toHaveBeenCalled();
        finishNotices();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(results).toHaveBeenCalledOnce();
        expect(notices).toHaveBeenCalledOnce();
    });

    it('routes authorized Notes searches through the required scoped service', async () => {
        const routes: Route[] = [];
        const store = makeStore();
        vi.mocked(store.getWorkspaces).mockResolvedValue([{
            id: 'workspace-1',
            name: 'Workspace One',
            rootPath: '/tmp/workspace-1',
        }]);
        const search = vi.fn().mockResolvedValue({
            results: [{ path: 'note.md', matches: [{ line: 1, text: 'needle' }] }],
            truncated: false,
        });
        registerAllRoutes(routes, makeOpts({
            store,
            dataDir: tmpDir,
            notesSearchService: { search } as any,
        }));
        const found = findRoute(routes, 'GET', '/api/workspaces/workspace-1/notes/search');
        expect(found).toBeDefined();

        const res = fakeRes();
        await found!.route.handler({
            url: '/api/workspaces/workspace-1/notes/search?q=needle',
        } as any, res, found!.match);

        expect(search).toHaveBeenCalledWith({
            workspaceId: 'workspace-1',
            rootId: 'default',
            absolutePath: path.join(tmpDir, 'repos', 'workspace-1', 'notes'),
            isDefault: true,
            isTaskDerived: false,
        }, 'needle');
        expect(res.statusCode).toBe(200);
        expect(JSON.parse(res.body)).toEqual({
            results: [{ path: 'note.md', matches: [{ line: 1, text: 'needle' }] }],
            truncated: false,
        });
    });

    it('registers no wiki API routes', () => {
        const routes: Route[] = [];
        const result = registerAllRoutes(routes, makeOpts());
        expect(result).not.toHaveProperty('wikiManager');
        const patterns = routes.map(r => (typeof r.pattern === 'string' ? r.pattern : r.pattern.toString()));
        expect(patterns.some(p => p.includes('/api/wikis'))).toBe(false);
    });

    it('returns GitHub and Azure Boards work-item pollers', () => {
        const routes: Route[] = [];
        const result = registerAllRoutes(routes, makeOpts({ dataDir: tmpDir }));

        expect(result.workItemGitHubPullPoller).toBeDefined();
        expect(result.workItemAzureBoardsPullPoller).toBeDefined();
    });

    it('reconfigures both work-item provider pollers when work-item preferences change', async () => {
        const routes: Route[] = [];
        const result = registerAllRoutes(routes, makeOpts({ dataDir: tmpDir }));
        const githubConfigure = vi.spyOn(result.workItemGitHubPullPoller, 'configureWorkspace').mockResolvedValue(undefined);
        const azureConfigure = vi.spyOn(result.workItemAzureBoardsPullPoller, 'configureWorkspace').mockResolvedValue(undefined);
        const found = findRoute(routes, 'PATCH', '/api/workspaces/workspace-1/preferences');
        expect(found).toBeDefined();

        const res = fakeRes();
        await found!.route.handler(fakeJsonReq('PATCH', {
            workItems: {
                sync: {
                    github: { pollingEnabled: false },
                    azureBoards: { pollingEnabled: false },
                },
            },
        }), res, found!.match);

        expect(res.statusCode).toBe(200);
        expect(githubConfigure).toHaveBeenCalledWith('workspace-1');
        expect(azureConfigure).toHaveBeenCalledWith('workspace-1');
    });

    it('includes at minimum one route for each core area', () => {
        const routes: Route[] = [];
        registerAllRoutes(routes, makeOpts());

        const patterns = routes.map(r => (typeof r.pattern === 'string' ? r.pattern : r.pattern.toString()));

        // Processes
        expect(patterns.some(p => p.includes('/api/processes'))).toBe(true);
        // Queue
        expect(patterns.some(p => p.includes('/api/queue'))).toBe(true);
        // Schedules (nested under /api/workspaces/:id/schedules)
        expect(patterns.some(p => p.includes('schedules'))).toBe(true);
        // Tasks (nested under /api/workspaces/:id/tasks)
        expect(patterns.some(p => p.includes('tasks'))).toBe(true);
        // Workflows (nested under /api/workspaces/:id/workflows or /summary)
        expect(patterns.some(p => p.includes('summary'))).toBe(true);
        // Admin
        expect(patterns.some(p => p.includes('/api/admin'))).toBe(true);
        // Agent providers
        expect(patterns.some(p => p.includes('/api/agent-providers'))).toBe(true);
        // Logs
        expect(patterns.some(p => p.includes('/api/logs'))).toBe(true);
        // Remote servers
        expect(patterns.some(p => p.includes('/api/servers'))).toBe(true);
        // Terminal status
        expect(patterns.some(p => p.includes('/api/terminal/status'))).toBe(true);
        // Memory
        expect(patterns.some(p => p.includes('/api/memory'))).toBe(true);
    });

    it('does not mutate the opts object', () => {
        const routes: Route[] = [];
        const opts = makeOpts();
        const storeBefore = opts.store;
        registerAllRoutes(routes, opts);
        expect(opts.store).toBe(storeBefore);
    });

    it('can be called multiple times with separate routes arrays', () => {
        const routes1: Route[] = [];
        const routes2: Route[] = [];
        registerAllRoutes(routes1, makeOpts());
        registerAllRoutes(routes2, makeOpts());
        expect(routes1.length).toBe(routes2.length);
        expect(routes1).not.toBe(routes2);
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

        expect(result.dreamIdleScheduler).toBeDefined();
        const found = findRoute(routes, 'POST', '/api/workspaces/ws-dream/dreams/run');
        expect(found).toBeDefined();
        const res = fakeRes();
        await found!.route.handler(fakeJsonReq('POST', {}), res, found!.match);

        expect(res.statusCode).toBe(202);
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
