import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import { ChatMode, ChatService, ChatState, ChatView, DeliveryMode, MessageView, Role, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { RepoQueueRegistry, SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { ChatLayout } from '@plusplusoneplusplus/coc-native';
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerChatService } from '../../src/server/rpc/chat-service';
import { registerQueueRoutes } from '../../src/server/queue/queue-handler';
import { MultiRepoQueueRouter } from '../../src/server/queue/multi-repo-queue-router';
import { createChatMessageOps } from '../../src/server/processes/chat-message-ops';
import { createChatSettingsOps } from '../../src/server/processes/chat-settings-ops';
import { createChatUpdates } from '../../src/server/processes/chat-updates';
import { createRepoChatHistoryOps } from '../../src/server/processes/repo-chat-history-ops';
import { createChatReadOps } from '../../src/server/processes/chat-read-ops';
import { SqliteQueuePersistence } from '../../src/server/queue/sqlite-queue-persistence';
import { createProjectActivityOps } from '../../src/server/workspaces/project-activity-ops';
import { readRepoQueueSnapshot } from '../../src/server/routes/queue-stats';

const sdk = createMockSDKService();
vi.mock('../../src/agents', async importOriginal => ({
    ...await importOriginal<typeof import('../../src/agents')>(),
    sdkServiceRegistry: { getOrThrow: () => sdk.service },
}));
vi.mock('../../src/server/executors/chat-turn-context-builder', () => ({
    buildChatTurnContext: async () => ({
        tools: [], toolGuidance: '', excludedTools: [], browserPrompt: '', orchestrator: false,
        parts: { toolGuidance: '', projectThreadsDigest: '' }, dispose: () => {},
        askUser: { askApproval: vi.fn(), answerQuestion: vi.fn(), skipQuestion: vi.fn(), answerQuestions: vi.fn(), cancelAll: vi.fn() },
    }),
}));

const GLOBAL = 'global-workspace-00';
const PROJECT = 'group-readiness';
const REPO = 'repo-readiness';
const scopes = [
    { name: 'repo', request: { repoId: REPO }, workspaceId: REPO },
    { name: 'project', request: { projectId: PROJECT }, workspaceId: PROJECT },
    { name: 'without a repo', request: {}, workspaceId: GLOBAL },
];

describe('CreateChat readiness over HTTP', () => {
    let dataDir: string;
    let server: http.Server;
    let store: SqliteProcessStore;
    let router: MultiRepoQueueRouter;
    let persistence: SqliteQueuePersistence;
    let client: ReturnType<typeof chats>;

    function chats(baseUrl: string) {
        return createCocClient(ChatService, createCocTransport({ baseUrl }));
    }

    beforeEach(async () => {
        sdk.resetAll();
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-chat-ready-'));
        await start();
    });

    async function start() {
        store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        router = new MultiRepoQueueRouter(new RepoQueueRegistry(), store, {
            dataDir, aiService: sdk.service, autoStart: false, sharedConcurrency: 1, exclusiveConcurrency: 1,
        });
        persistence = new SqliteQueuePersistence(router, store.getDatabase());
        persistence.restore();
        for (const id of [GLOBAL, PROJECT, REPO]) {
            const rootPath = path.join(dataDir, 'workspaces', id);
            fs.mkdirSync(rootPath, { recursive: true });
            await store.registerWorkspace({ id, name: id, rootPath });
            router.registerRepoId(id, rootPath);
        }
        fs.mkdirSync(path.join(dataDir, 'repos', PROJECT), { recursive: true });
        const groupPath = path.join(dataDir, 'repos', PROJECT, 'group.json');
        if (!fs.existsSync(groupPath)) {
            fs.writeFileSync(groupPath, JSON.stringify({ name: 'Readiness', members: [REPO], memberChatsInRepos: true }));
        }
        const queue = registerQueueRoutes([], router, store, path.join(dataDir, 'workspaces', GLOBAL), {
            dataDir, getDefaultProvider: () => 'copilot',
        });
        const handle = createRpcHandler(rpc => registerChatService(rpc, {
            dataDir, store, queue,
            reads: createChatReadOps({ store, bridge: router, dataDir }),
            projectActivity: createProjectActivityOps({
                store, dataDir, readQueue: workspaceId => readRepoQueueSnapshot({ bridge: router, store }, workspaceId),
            }),
            messages: createChatMessageOps({ store, bridge: router, dataDir }),
            chatSettings: createChatSettingsOps({ store, bridge: router, dataDir }),
            chatUpdates: createChatUpdates({ store, layout: new ChatLayout(store.getDatabase()) }),
            repoChatHistory: createRepoChatHistoryOps({ store, bridge: router }),
        }));
        server = http.createServer((req, res) => {
            if (!handle(req, res)) { res.writeHead(404); res.end(); }
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        client = chats(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    }

    async function stop() {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        await persistence.stored();
        persistence.dispose();
        router.dispose();
        store.close();
    }

    afterEach(async () => {
        await stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('lists waiting chats once and shows their first messages across restart', async () => {
        const waiting = [];
        for (const scope of scopes) {
            const prompt = `First message while the ${scope.name} queue is stopped`;
            const { chat } = await client.createChat({ ...scope.request, text: prompt, mode: ChatMode.ASK });
            waiting.push({ ...scope, id: chat!.id, prompt });
        }
        const projectIds = waiting.filter(row => row.workspaceId !== GLOBAL).map(row => row.id).sort();
        const checkWaiting = async () => {
            const fullRead = vi.spyOn(store, 'getProcess').mockRejectedValue(new Error('Unbounded history read'));
            const list = await client.listChats({ allWorkspaces: true });
            expect(list.chats.map(row => row.id).sort()).toEqual(waiting.map(row => row.id).sort());
            expect(list.chats.every(row => row.detail?.status === 'queued')).toBe(true);
            const threads = await client.listChats({ projectId: PROJECT, includeDetail: true });
            expect(threads.chats.map(row => row.id)).toEqual([waiting.find(row => row.workspaceId === PROJECT)!.id]);
            expect(threads.chats[0].detail?.status).toBe('queued');
            const { projectFeed: feed } = await client.listChats({ projectId: PROJECT, projectFeed: {} });
            expect(feed?.sources.every(source => source.available)).toBe(true);
            expect(feed?.counts).toMatchObject({ total: 2, queued: 2, running: 0, history: 0, partial: false });
            expect(feed?.queued.map(row => row.item?.processId ?? `queue_${row.item?.id}`).sort()).toEqual(projectIds);
            expect(feed?.queued.every(row => row.item?.status === 'queued')).toBe(true);
            for (const { id, prompt, request } of waiting) {
                const ownList = await client.listChats({ ...request, includeDetail: true });
                expect(ownList.chats.map(row => row.id)).toEqual([id]);
                expect(ownList.chats[0].detail?.status).toBe('queued');
                expect(ownList.chats[0].preview).toBe(prompt);
                const detail = await client.getChat({ id, view: ChatView.FULL, turnsLimit: 50 });
                expect(detail.chat?.detail?.fullPrompt).toBe(prompt);
                for (const view of [MessageView.UNSPECIFIED, MessageView.FULL]) {
                    const page = await client.listMessages({ chatId: id, view, pageSize: 50 });
                    expect(page.messages).toHaveLength(1);
                    expect(page.messages[0].role).toBe(Role.USER);
                    expect(page.messages[0].parts).toMatchObject([{ kind: { case: 'text', value: prompt } }]);
                    expect(page.nextPageToken).toBe('');
                    const older = await client.listMessages({ chatId: id, view, pageSize: 50, pageToken: '0' });
                    expect(older.messages).toEqual([]);
                    if (view === MessageView.FULL) {
                        await expect(client.listMessages({ chatId: id, workspaceId: 'other', view })).rejects.toMatchObject({ code: Code.NotFound });
                        expect(page.totalTurns).toBe(1);
                        expect(page.oldestTurnIndex).toBe(0);
                        expect(page.hasMore).toBe(false);
                        expect(page.messages[0].turn?.content).toBe(prompt);
                    }
                }
            }
            expect(fullRead).not.toHaveBeenCalled();
            fullRead.mockRestore();
            for (const { id } of waiting) expect((await store.getProcess(id))?.conversationTurns ?? []).toEqual([]);
            expect(sdk.mockSendMessage).not.toHaveBeenCalled();
        };
        await checkWaiting();
        await stop();
        await start();
        await checkWaiting();
        router.activateQueueProcessing();
        for (const { id } of waiting) {
            await expect.poll(async () => (await store.getProcess(id))?.status, { timeout: 10_000 }).toBe('completed');
            expect((await client.listMessages({ chatId: id })).messages.map(message => message.role)).toEqual([Role.USER, Role.ASSISTANT]);
        }
        expect(sdk.mockSendMessage).toHaveBeenCalledTimes(3);
        const { projectFeed: feed } = await client.listChats({ projectId: PROJECT, projectFeed: {} });
        expect(feed?.counts).toMatchObject({ total: 2, queued: 0, running: 0, history: 2 });
        expect(feed?.history.map(row => row.item?.id).sort()).toEqual(projectIds);
    });

    it.each(scopes.flatMap(scope => [false, true].map(processing => ({ ...scope, processing }))))(
        'queues immediate messages once, in order, $name (processing=$processing)', async ({ request, workspaceId, processing }) => {
            if (processing) router.activateQueueProcessing();
            const ids: string[] = [];
            for (let i = 0; i < 10; i++) {
                const { chat } = await client.createChat({ ...request, text: `first ${i}`, mode: ChatMode.ASK });
                const id = chat!.id;
                ids.push(id);
                const sent = await client.sendMessage({ chatId: id, text: `second ${i}`, idempotencyKey: 'second' });
                expect(sent.delivery?.delivery).toBe('queued');
                await client.sendMessage({ chatId: id, text: `second ${i}`, idempotencyKey: 'second' });
                await client.sendMessage({ chatId: id, text: `third ${i}`, delivery: processing ? DeliveryMode.QUEUE : DeliveryMode.STEER });
                if (!processing) {
                    expect((await client.getChat({ id })).chat?.queued.map(message => message.text)).toEqual([`second ${i}`, `third ${i}`]);
                }
                expect((await store.getProcess(id))?.metadata?.workspaceId).toBe(workspaceId);
                await client.updateChat({
                    chat: { id, title: `renamed ${i}`, metadata: { readiness: i }, pinned: true },
                    updateMask: { paths: ['title', 'metadata', 'pinned'] },
                });
            }
            if (!processing) expect(sdk.mockSendMessage).not.toHaveBeenCalled();

            router.activateQueueProcessing();
            for (const [i, id] of ids.entries()) {
                await expect.poll(async () => {
                    const process = await store.getProcess(id);
                    return process?.status === 'completed' && process.conversationTurns?.filter(turn => turn.role === 'assistant').length;
                }, { timeout: 20_000 }).toBe(3);
                const messages = (await client.listMessages({ chatId: id })).messages;
                expect(messages.filter(message => message.role === Role.USER).map(message =>
                    message.parts.map(part => part.kind.case === 'text' ? part.kind.value : '').join(''),
                )).toEqual([`first ${i}`, `second ${i}`, `third ${i}`]);
                const { chat } = await client.getChat({ id });
                expect(chat).toMatchObject({ title: `renamed ${i}`, pinned: true, metadata: { readiness: i } });
                expect((await store.getProcess(id))?.metadata?.initialTurnPending).toBeUndefined();
            }
            expect(sdk.mockSendMessage).toHaveBeenCalledTimes(30);
        },
    );

    it.each(scopes)('updates, stops and deletes immediately, $name', async ({ request }) => {
        for (let i = 0; i < 10; i++) {
            const { chat } = await client.createChat({ ...request, text: 'first', mode: ChatMode.ASK });
            const id = chat!.id;
            expect((await client.updateChat({
                chat: { id, title: 'renamed' }, updateMask: { paths: ['title'] },
            })).chat?.title).toBe('renamed');
            // Deleting live work still requires Stop, not a missing-chat error.
            await expect(client.deleteChat({ id })).rejects.toMatchObject({ code: Code.FailedPrecondition });
            expect((await client.stopChat({ id })).chat?.state).not.toBe(ChatState.WORKING);
            expect((await store.getProcess(id))?.status).toBe('cancelled');
            await client.deleteChat({ id });
            await expect(client.getChat({ id })).rejects.toMatchObject({ code: Code.NotFound });
        }
        router.activateQueueProcessing();
        expect(sdk.mockSendMessage).not.toHaveBeenCalled();
    });

    it.each([false, true])('initializes a cold resume once (interrupted=%s)', async interrupted => {
        const history = [
            { role: 'user' as const, content: 'old question', timestamp: new Date(), turnIndex: 0, timeline: [] },
            { role: 'assistant' as const, content: 'old answer', timestamp: new Date(), turnIndex: 1, timeline: [] },
        ];
        await store.addProcess({
            id: 'old-chat', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: 'old question', fullPrompt: 'old question',
            metadata: { type: 'chat', workspaceId: REPO }, conversationTurns: history,
        });
        const { chat } = await client.createChat({ task: {
            type: 'chat', payload: { kind: 'chat', mode: 'ask', prompt: 'new question', workspaceId: REPO, resumedFrom: 'old-chat' },
        } });
        const id = chat!.id;
        if (interrupted) {
            await store.appendConversationTurn(id, turnIndex => ({ ...history[0], turnIndex, historical: true }));
        }
        await client.sendMessage({ chatId: id, text: 'next question' });
        router.activateQueueProcessing();
        await expect.poll(async () => (await store.getProcess(id))?.conversationTurns?.length, { timeout: 10_000 }).toBe(6);
        const saved = await store.getProcess(id);
        expect(saved?.conversationTurns?.filter(turn => turn.role === 'user').map(turn => turn.content)).toEqual([
            'old question', expect.stringContaining('new question'), expect.stringContaining('next question'),
        ]);
        expect(saved?.conversationTurns?.map(turn => turn.turnIndex)).toEqual([0, 1, 2, 3, 4, 5]);
        expect(sdk.mockSendMessage).toHaveBeenCalledTimes(2);
    });

    it('does not acknowledge or execute a chat whose initial record could not be saved', async () => {
        vi.spyOn(store, 'addProcess').mockRejectedValueOnce(new Error('Cannot save chat'));
        await expect(client.createChat({ text: 'first' })).rejects.toThrow('Cannot save chat');
        const tasks = [...router.registry.getAllQueues().values()].flatMap(queue => queue.getAll());
        expect(tasks).toHaveLength(1);
        expect(tasks[0].status).toBe('cancelled');
        expect(await store.getAllProcesses()).toEqual([]);
        router.activateQueueProcessing();
        expect(sdk.mockSendMessage).not.toHaveBeenCalled();
    });
});
