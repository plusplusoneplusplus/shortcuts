/**
 * GetQueue, UpdateQueue, GetChat, UpdateChat, CreateChat, SendMessage, StopChat,
 * AnswerQuestion, CompactChat, RetryNow, ForkChat, DeleteMessage, UpdateMessage's
 * text and DeleteChat answered by coc-server while it owns the task queues. Reads are compared with Node's
 * answers byte for byte. A change is made by coc-server in one repo and by
 * Node (`?node`) in another with the same tasks, and both must end up alike.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { NoteChatBindingStore } from '@plusplusoneplusplus/coc-native';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';
import { oneAnswer, sameAnswer, type ChatMethod } from './front-parity';

type Loose = Record<string, any>;

const why = rustFrontUnavailable();
/** The repo coc-server changes, and the one Node does. */
const [OURS, NODES] = ['ws-ours', 'ws-node'];
const HOUR = 3_600_000;
const CLAUDE_SESSION = '11111111-1111-4111-8111-111111111111';

describe.skipIf(why !== undefined)(`Rust front queue calls${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    let root: string;
    /** The queued chats of each repo, in the order they were made. */
    const chats: Record<string, string[]> = { [OURS]: [], [NODES]: [] };

    /** A JSON call; the status with the answer or the error. */
    async function call(service: string, method: string, request: object, node = false): Promise<{ status: number; body: Loose }> {
        const answer = await fetch(`${front.url}/rpc/coc.v1.${service}/${method}${node ? '?node' : ''}`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request),
        });
        return { status: answer.status, body: await answer.json() as Loose };
    }

    const read = (request: object) => sameAnswer<{ queue: Loose }>(front.url, 'getQueue', request);

    /** Without what differs between two runs: ids by their order, and times. */
    function alike(repo: string, value: unknown): unknown {
        const seen: string[] = [];
        const text = JSON.stringify(value, (_, part) => {
            if (typeof part === 'number' && part > 1.79e12) {return 'time';}
            if (typeof part !== 'string') {return part;}
            if (/^\d{4}-\d\d-\d\dT/.test(part)) {return 'time';}
            const made = chats[repo].findIndex(id => part === id || `queue_${part}` === id);
            if (made >= 0) {return `task ${made}`;}
            if (!/^(pause|marker|\d{13})/.test(part)) {return part.replaceAll(repo, 'REPO').replaceAll(path.basename(root), 'ROOT');}
            if (!seen.includes(part)) {seen.push(part);}
            return `id ${seen.indexOf(part)}`;
        });
        return JSON.parse(text);
    }

    /** Make the same change on both sides: the same answer, and the same queue after it. */
    async function change(method: string, request: (repo: string) => object): Promise<Loose> {
        const ours = await call('ChatService', method, request(OURS));
        const nodes = await call('ChatService', method, request(NODES), true);
        expect({ ...ours, body: alike(OURS, ours.body) }).toEqual({ ...nodes, body: alike(NODES, nodes.body) });
        const queues = [];
        for (const repoId of [OURS, NODES]) {queues.push(alike(repoId, await read({ repoId, includeHistory: true })));}
        expect(queues[0]).toEqual(queues[1]);
        return ours;
    }

    const update = (request: object) => change('UpdateQueue', repoId => ({ repoId, ...request }));
    const place = (index: number, queue: object, paths: string) => change('UpdateChat', repo => ({ chat: { id: chats[repo][index], queue }, updateMask: paths }));

    async function addTask(repo: string, task: object): Promise<void> {
        const { status, body } = await call('ChatService', 'CreateChat', { task: { repoId: repo, workingDirectory: path.join(root, repo), ...task } });
        expect(status, JSON.stringify(body)).toBe(200);
        chats[repo].push(body.chat.id);
    }

    async function addProcess(id: string, repo: string, over: Loose = {}): Promise<void> {
        await store.addProcess({
            id, type: 'chat', promptPreview: id, fullPrompt: id, status: 'completed', startTime: new Date(1_790_000_000_000), endTime: new Date(1_790_000_100_000),
            title: `Title of ${id}`, ...over, metadata: { type: 'chat', workspaceId: repo, mode: 'ask', ...over.metadata },
        } as unknown as AIProcess);
    }

    beforeAll(async () => {
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-queue-calls-')));
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_QUEUE: 'server', COC_SERVICE_OWNER_CHAT_SERVICE: 'server', CLAUDE_CONFIG_DIR: path.join(root, 'claude') }, false, undefined, ['features:', '  chatPad: true']);
        // A Claude session whose last message, `u2`, can be taken back.
        const sessions = path.join(root, 'claude', 'projects', '-here');
        fs.mkdirSync(sessions, { recursive: true });
        fs.writeFileSync(path.join(sessions, `${CLAUDE_SESSION}.jsonl`), [
            { type: 'user', uuid: 'u1', parentUuid: null, message: { content: 'first' } }, { type: 'assistant', uuid: 'a1', parentUuid: 'u1' },
            { type: 'user', uuid: 'u2', parentUuid: 'a1', message: { content: 'second' } }, { type: 'assistant', uuid: 'a2', parentUuid: 'u2' },
        ].map(entry => `${JSON.stringify(entry)}\n`).join(''));
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        for (const repo of [OURS, NODES]) {
            fs.mkdirSync(path.join(root, repo));
            expect((await call('ProjectService', 'CreateRepo', { id: repo, rootPath: path.join(root, repo), name: 'queue' })).status).toBe(200);
        }
    }, 180_000);
    afterAll(async () => {
        store?.close();
        await front?.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('reads empty queues, and refuses a repo it does not know', async () => {
        await read({});
        await read({ statsOnly: true, includeRepos: true });
        await read({ repoId: 'unknown' });
        await read({ repoId: 'unknown', includeHistory: true });
        await sameAnswer(front.url, 'getQueue', { repoId: 'unknown', statsOnly: true });
        await sameAnswer(front.url, 'updateQueue', { repoId: 'unknown', addPauseMarker: { afterIndex: 0 } });
        await sameAnswer(front.url, 'updateQueue', { repoId: 'unknown', releaseRepoGate: true });
        await sameAnswer(front.url, 'updateQueue', { repoId: 'unknown', clearQueued: true, clearHistory: true });
    }, 60_000);

    it('pauses and delays a queue', async () => {
        await update({ controls: { paused: true }, updateMask: 'paused' });
        const later = new Date(Date.now() + 5 * HOUR).toISOString();
        await update({ controls: { paused: true, pausedUntil: later, autopilotPaused: true, autopilotPausedUntil: later }, updateMask: 'paused,autopilotPaused' });
        await update({ controls: { taskDelayMinutes: 5, autopilotTaskDelayMinutes: 15 }, updateMask: 'taskDelayMinutes,autopilotTaskDelayMinutes' });
        await update({ skipTaskDelay: 'QUEUE_SCOPE_ALL' });
        await update({ controls: {}, updateMask: 'autopilotPaused,taskDelayMinutes,autopilotTaskDelayMinutes' });
        const { body } = await update({ controls: { paused: true }, updateMask: 'paused' });
        expect(body.queue.stats).toMatchObject({ paused: true });
        expect(body.queue.stats.autopilotPaused).toBeUndefined();
    }, 60_000);

    it('reads waiting tasks, markers and finished chats', async () => {
        for (const repo of [OURS, NODES]) {
            await addTask(repo, { type: 'chat', payload: { kind: 'chat', mode: 'ask', prompt: 'What is this?' } });
            await addTask(repo, { type: 'chat', priority: 'high', displayName: 'Named', payload: { kind: 'chat', mode: 'autopilot', prompt: 'Do it' }, config: { model: 'gpt-5', reasoningEffort: 'high' } });
            await addTask(repo, { type: 'run-script', displayName: 'A script', payload: { kind: 'run-script', script: 'echo hi' } });
            await addTask(repo, { type: 'chat', payload: { kind: 'chat', mode: 'autopilot', prompt: 'Last one' } });
            await addProcess(`done-${repo}`, repo);
            await addProcess(`failed-${repo}`, repo, { status: 'failed', error: 'It broke', type: 'run-script', metadata: { type: 'run-script' } });
            await addProcess(`cancelled-${repo}`, repo, { status: 'cancelled', startTime: new Date(1_790_000_050_000) });
            // Runs without a task.
            await addProcess(`running-${repo}`, repo, { status: 'running', endTime: undefined });
        }
        const { body } = await update({ addPauseMarker: { afterIndex: 1, durationHours: 2, scope: 'QUEUE_SCOPE_AUTOPILOT' } });
        expect(body.pauseMarkerId).toBeTruthy();
        for (const over of [
            {}, { type: 'chat' }, { type: 'run-script' }, { statsOnly: true }, { includeRepos: true }, { includeHistory: true }, { includeHistory: true, type: 'chat', historyLimit: 1 },
            { includeHistory: true, historyStatuses: ['failed', 'cancelled'] }, { type: 'no such type' },
        ]) {
            for (const repoId of ['', OURS]) {await sameAnswer(front.url, 'getQueue', { repoId, ...over });}
        }
        const { queue } = await read({ repoId: OURS, includeHistory: true });
        expect(queue.queued).toHaveLength(5);
        expect(queue.history).toHaveLength(3);
        expect(queue.stats).toMatchObject({ queued: 4, running: 1 });
    }, 60_000);

    it('moves, freezes and admits a waiting chat', async () => {
        await place(3, { position: 0, priority: 'high' }, 'queue.position,queue.priority');
        await place(3, { position: 2 }, 'queue.position');
        await place(0, { frozen: true }, 'queue.frozen');
        await place(1, { frozen: true, frozenUntil: new Date(Date.now() + 3 * HOUR).toISOString() }, 'queue.frozen');
        await place(0, { frozen: false }, 'queue.frozen');
        await place(3, { admitted: true }, 'queue.admitted');
        await place(3, { admitted: false, position: 1 }, 'queue.admitted,queue.position');
    }, 60_000);

    it('reads one chat with what the queue knows of it', async () => {
        const get = (request: object) => sameAnswer<{ chat?: Loose }>(front.url, 'getChat', request);
        const messages = (request: object) => sameAnswer<{ messages?: Loose[] }>(front.url, 'listMessages', request);
        const own = 'ws-reads';
        chats[own] = [];
        fs.mkdirSync(path.join(root, own));
        expect((await call('ProjectService', 'CreateRepo', { id: own, rootPath: path.join(root, own), name: own })).status).toBe(200);
        expect((await call('ChatService', 'UpdateQueue', { repoId: own, controls: { paused: true }, updateMask: 'paused' })).status).toBe(200);
        const pictures = path.join(root, 'pictures.json');
        fs.writeFileSync(pictures, JSON.stringify(['data:image/png;base64,AAAA']));
        await addTask(own, { type: 'chat', payload: { kind: 'chat', mode: 'ask', prompt: 'What is this?' } });
        await addTask(own, { type: 'chat', displayName: 'Named', payload: { kind: 'chat', mode: 'autopilot', prompt: 'Do it', workspaceId: own, context: { browserMode: true } }, config: { model: 'gpt-5', reasoningEffort: 'high' } });
        await addTask(own, { type: 'run-script', displayName: 'A script', payload: { kind: 'run-script', script: 'echo hi' } });
        await addTask(own, { type: 'chat', payload: { kind: 'chat', mode: 'ask', prompt: `Look at these, ${'a long prompt '.repeat(9)}`, imagesFilePath: pictures, workspaceId: own, chatStyle: 'terse' } });
        const [plain, named, script, withImages] = chats[own];
        // Chats a queue once had: two ended, one still runs.
        await addProcess('queue_ended', own, { result: 'The result', customTitle: 'Mine', metadata: { model: 'gpt-5' } });
        await addProcess('queue_broken', own, { status: 'failed', error: 'It broke', type: 'run-script', metadata: { type: 'run-script' } });
        await addProcess('queue_running', own, { status: 'running', endTime: undefined });
        const everything = { includeQueueTask: true, includeQueueImages: true, includeResolvedPrompt: true, includeQueueProviders: true };
        for (const id of [plain, named, script, withImages, 'queue_ended', 'queue_broken', 'queue_running', `done-${OURS}`, `queue_done-${OURS}`, 'queue_none', 'none', '']) {
            for (const over of [
                {}, { view: 'CHAT_VIEW_FULL' }, { view: 'CHAT_VIEW_RECORD' }, { includeChildren: true }, { workspaceId: own }, { workspaceId: 'elsewhere' },
                { jobPreview: true }, { jobPreview: true, workspaceId: own }, { jobPreview: true, workspaceId: 'elsewhere' },
                { includeQueueTask: true }, { includeQueueTask: true, view: 'CHAT_VIEW_RECORD' }, { includeQueueTask: true, workspaceId: 'elsewhere' },
                { includeQueueImages: true }, { includeResolvedPrompt: true }, { includeQueueProviders: true }, everything,
            ]) {await get({ id, ...over });}
            for (const over of [{}, { view: 'MESSAGE_VIEW_FULL' }, { pinnedOnly: true }, { workspaceId: own }, { workspaceId: 'elsewhere' }, { pageToken: '3' }]) {
                await messages({ chatId: id, ...over });
            }
        }
        // A script that waits has no record, and nothing was said in it.
        expect(await messages({ chatId: script })).toEqual({});
        expect((await get({ id: withImages, includeQueueTask: true, includeQueueImages: true })).chat?.queue.images).toEqual(['data:image/png;base64,AAAA']);
        expect((await get({ id: plain, includeResolvedPrompt: true })).chat?.queue.resolvedPrompt).toMatchObject({ resolvedPrompt: expect.stringContaining('What is this?') });
        expect((await get({ id: 'queue_ended', includeQueueTask: true })).chat?.queue).toBeTruthy();
        expect((await get({ id: plain, jobPreview: true, workspaceId: own })).chat?.detail?.jobPreview).toBeTruthy();
    }, 120_000);

    it('refuses the same changes with the same words', async () => {
        const id = chats[OURS][0];
        const refused: [ChatMethod, object][] = [
            ['updateChat', { chat: { id, queue: { priority: 'high', position: 1 } }, updateMask: 'queue.priority,queue.position' }],
            ['updateChat', { chat: { id, queue: { priority: 'high' } }, updateMask: 'queue.priority' }],
            ['updateChat', { chat: { id }, updateMask: 'queue.position' }],
            ['updateChat', { chat: { id, queue: { position: -5 } }, updateMask: 'queue.position' }],
            ['updateChat', { chat: { id, queue: {} }, updateMask: 'queue.frozen' }],
            ['updateChat', { chat: { id, queue: {} }, updateMask: 'queue.admitted' }],
            ['updateChat', { chat: { id, queue: { frozen: true, frozenUntil: '2001-01-01T00:00:00Z' } }, updateMask: 'queue.frozen' }],
            ['updateChat', { chat: { id: 'queue_gone', queue: { position: 0 } }, updateMask: 'queue.position' }],
            ['updateChat', { chat: { id: 'plain', queue: { position: 0 } }, updateMask: 'queue.position' }],
            ['updateChat', { chat: {}, updateMask: 'queue.position' }],
            ['updateQueue', { repoId: OURS, controls: {}, updateMask: 'paused,draining' }],
            ['updateQueue', { repoId: OURS, controls: { paused: true, pausedUntil: '2001-01-01T00:00:00Z' }, updateMask: 'paused' }],
            ['updateQueue', { repoId: OURS, controls: { taskDelayMinutes: 7 }, updateMask: 'taskDelayMinutes' }],
            ['updateQueue', { repoId: OURS, addPauseMarker: { durationHours: -1 } }],
            ['updateQueue', { repoId: OURS, removePauseMarkerId: 'gone' }],
            ['updateQueue', { repoId: OURS, releaseRepoGate: true }],
            ['updateQueue', { releaseRepoGate: true }],
        ];
        for (const [method, request] of refused) {await sameAnswer(front.url, method, request);}
    }, 60_000);

    it('changes every queue together', async () => {
        const steps = [
            { controls: { paused: true, autopilotPaused: true, taskDelayMinutes: 5 }, updateMask: 'paused,autopilotPaused,taskDelayMinutes' },
            { controls: { paused: true }, updateMask: 'paused,autopilotPaused,taskDelayMinutes' },
        ];
        for (const step of steps) {
            const answers = [];
            for (const node of [false, true]) {
                const { status, body } = await call('ChatService', 'UpdateQueue', step, node);
                expect(status).toBe(200);
                answers.push(alike(OURS, body));
                await read({ includeRepos: true });
            }
            expect(answers[0]).toEqual(answers[1]);
        }
    }, 60_000);

    it('stops a waiting chat and deletes chats with those started from them', async () => {
        const started: Record<string, (string | undefined)[]> = {};
        const parents: [string, string | undefined][] = [['parent', undefined], ['child', 'parent'], ['grandchild', 'child'], ['queue_1700000000000-old', undefined]];
        for (const repo of [OURS, NODES]) {
            started[repo] = parents.map(([name]) => `${name}-${repo}`);
            for (const [name, parent] of parents) {await addProcess(`${name}-${repo}`, repo, { parentProcessId: parent && `${parent}-${repo}` });}
            new NoteChatBindingStore(store.getDatabase()).bind(repo, 'note.md', `1700000000000-old-${repo}`);
            await addTask(repo, { type: 'chat', payload: { kind: 'chat', mode: 'ask', prompt: 'Never runs' } });
        }
        const waiting = (repo: string) => chats[repo].at(-1)!;
        const refused = await change('DeleteChat', repo => ({ id: waiting(repo) }));
        expect(refused.status).toBe(400);
        await change('StopChat', repo => ({ id: waiting(repo) }));
        expect((await read({ repoId: OURS, includeHistory: true })).queue.history.some((row: Loose) => `queue_${row.id}` === waiting(OURS))).toBe(true);
        await sameAnswer(front.url, 'stopChat', { id: waiting(OURS) });
        for (let i = 0; i < 2; i++) {await change('DeleteChat', repo => ({ id: waiting(repo) }));}
        for (let i = 0; i < 2; i++) {await change('DeleteChat', repo => ({ id: `queue_1700000000000-old-${repo}` }));}
        await change('DeleteChat', repo => ({ id: `parent-${repo}` }));
        for (const repo of [OURS, NODES]) {
            for (const id of started[repo]) {expect(await store.getProcess(id!), id).toBeUndefined();}
            expect(new NoteChatBindingStore(store.getDatabase()).get(repo, 'note.md')).toBeUndefined();
        }
        await sameAnswer(front.url, 'deleteChat', { id: 'unknown' });
    }, 60_000);

    it('removes markers, waiting tasks and finished chats', async () => {
        const markers: Loose = {};
        for (const repoId of [OURS, NODES]) {markers[repoId] = (await read({ repoId })).queue.queued.find((item: Loose) => item.pauseMarker).pauseMarker.id;}
        await change('UpdateQueue', repoId => ({ repoId, removePauseMarkerId: markers[repoId] }));
        const { body: queued } = await update({ clearQueued: true });
        expect(queued.cleared).toBe(4);
        const { body: finished } = await update({ clearHistory: true });
        expect(finished.cleared).toBe(3);
        const { queue } = await read({ repoId: OURS, includeHistory: true });
        expect(queue.history).toBeUndefined();
        await read({ includeHistory: true, includeRepos: true });
    }, 60_000);

    /** A chat made by coc-server in one place and by Node in another: the same answer, and the same task stored. */
    async function create(request: (repo: string, at: number) => object, sharedQueue = false): Promise<Loose> {
        const make = async (repo: string, at: number) => {
            const { status, body, byFront } = await oneAnswer(front.url, 'createChat', request(repo, at), at === 1);
            expect(status, JSON.stringify(body)).toBe(200);
            expect(byFront).toBe(at === 0);
            const { chat, message } = body as Loose;
            const row = store.getDatabase().prepare('SELECT * FROM queue_tasks WHERE id = ?').get(chat.id.replace('queue_', '')) as Loose;
            expect(row, 'the task is stored').toBeTruthy();
            if (message) {
                expect(await store.getProcess(chat.id), 'the admitted chat is stored').toMatchObject({
                    id: chat.id, metadata: { initialTurnPending: true },
                });
            }
            // Chats outside any repo share one queue.
            const task = { ...row, queue_position: undefined, payload: JSON.parse(row.payload), config: JSON.parse(row.config) };
            for (const file of task.payload.attachments ?? []) {expect(fs.existsSync(file.path)).toBe(true);}
            const text = JSON.stringify({ chat, message, task }, (_, part) => (typeof part === 'number' && part > 1.79e12) || (typeof part === 'string' && /^\d{4}-\d\d-\d\dT/.test(part)) ? 'time' : part);
            const same = [[chat.id.replace('queue_', ''), 'TASK'], ...chats[repo].map((id, n) => [id.replace('queue_', ''), `EARLIER ${n}`]), [repo, 'REPO'], [path.basename(root), 'ROOT'], ...(projects.length ? [[projects[at], 'PROJECT']] : [])];
            const result = { chat, row, alike: JSON.parse(same.reduce((shown, [own, name]) => shown.replaceAll(own, name), text)
                .replace(/coc-attach-\w+/g, 'FOLDER').replace(/"chainId":"[^"]+"/g, '"chainId":"CHAIN"').replace(/"repo_id":"[0-9a-f]{16,}"/, '"repo_id":"PATH"')
                .replace(/"repoId":"[0-9a-f]{16,}"/g, '"repoId":"PATH"')) };
            if (sharedQueue) {
                expect(chat.queue.position ?? 0).toBe(0);
                const stopped = await call('ChatService', 'StopChat', { id: chat.id }, at === 1);
                expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
                const deleted = await call('ChatService', 'DeleteChat', { id: chat.id }, at === 1);
                expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
            }
            return result;
        };
        const made = sharedQueue
            ? [await make(OURS, 0), await make(NODES, 1)]
            : await Promise.all([OURS, NODES].map(make));
        expect(made[0].alike).toEqual(made[1].alike);
        for (const key of ['payload', 'config']) {
            expect(JSON.stringify(made[0].alike.task[key]), 'the same order of keys').toBe(JSON.stringify(made[1].alike.task[key]));
        }
        made.forEach(({ chat }, at) => chats[[OURS, NODES][at]].push(chat.id));
        return made[0].alike;
    }
    let projects: string[] = [];
    const PNG = 'iVBORw0KGgo=';

    it('creates the same chats from queue tasks', async () => {
        const at = (repo: string) => ({ repoId: repo, workingDirectory: path.join(root, repo) });
        const chat = { kind: 'chat', mode: 'ask', prompt: 'What is this?' };
        const { chat: plain } = await create(repo => ({ task: { type: 'chat', ...at(repo), payload: { ...chat, workspaceId: repo } } }));
        expect(plain).toMatchObject({ state: 'CHAT_STATE_WORKING', queue: { status: 'queued', details: { config: { retryOnFailure: false } } } });
        for (const task of [
            { type: 'chat', prompt: '  From outside  ', images: ['data:image/png;base64,AAAA', 1], config: { model: 'gpt-5', reasoningEffort: 'high', timeoutMs: 1000, retryAttempts: 2 } },
            { type: 'chat', payload: { ...chat, provider: 'claude', chatStyle: 'terse', context: { zebra: 1, apple: { b: 1, a: 2 }, orchestrator: true, browserMode: true } } },
            { type: 'chat', payload: { ...chat, provider: 'codex', context: { autoProviderRouting: { requested: 'no', provider: 'claude', other: 1 } } }, config: { model: 'gpt-5', prGate: { autoMerge: true } } },
            { type: 'chat', payload: { ...chat, provider: 'freehand' }, config: { effortTier: 'high' } },
            { type: 'chat', payload: { ...chat, provider: 'claude' }, config: { effortTier: 'low', model: 'claude-opus-4', reasoningEffort: 'high' } },
            { type: 'chat', payload: { ...chat, mode: 'sentinel', prompt: '/browser look', attachments: [
                { name: 'a.png', mimeType: 'image/png', size: 8, dataUrl: `data:image/png;base64,${PNG}` },
                { name: 'b.txt', mimeType: 'text/plain', size: 2, dataUrl: 'data:text/plain;base64,aGk=' },
            ] } },
            { type: 'chat', payload: { ...chat, attachments: [{ name: 'broken', size: 1, dataUrl: 'nothing' }] } },
            { type: 'chat', payload: { ...chat, attachments: [{ type: 'file', path: root }] } },
            { type: 'chat', displayName: ' Named ', priority: 'high', payload: { ...chat, prompt: 'x'.repeat(80), customTitle: 'Own' } },
            { type: 'run-workflow', payload: { context: { files: ['notes/a.md'] } } },
            { type: 'run-script', payload: { script: 'echo hi' }, folderPath: 'here' },
            { type: 'custom', payload: { data: { prompt: 'Do it' } } },
        ]) {await create(repo => ({ task: { ...at(repo), ...task } }));}
        // A chosen model that cannot be the agent's is refused the same way, and nothing is stored.
        const stored = () => (store.getDatabase().prepare('SELECT COUNT(*) AS n FROM queue_tasks').get() as Loose).n;
        for (const [provider, model, agent] of [['codex', 'claude-opus-4', 'Codex'], ['claude', 'gpt-5', 'Claude']]) {
            const before = stored();
            const answers = await Promise.all([OURS, NODES].map((repo, node) => oneAnswer(front.url, 'createChat', { task: { type: 'chat', ...at(repo), payload: { ...chat, workspaceId: repo, provider }, config: { model } } }, node === 1)));
            for (const answer of answers) {
                expect(answer.status, JSON.stringify(answer.body)).toBe(400);
                expect(JSON.stringify(answer.body)).toContain(`The model ${model} can't be used with ${agent}. Pick one of ${agent}'s models, or leave the model out.`);
            }
            expect(answers[1].body).toEqual(answers[0].body);
            expect(stored(), 'nothing is stored').toBe(before);
        }
        const note = { ...chat, context: { noteChat: { notePath: 'plans/a.md', scope: 'per-section' } } };
        await create(repo => ({ task: { type: 'chat', ...at(repo), payload: { ...note, workspaceId: repo } } }));
        const bound = [OURS, NODES].map(repo => new NoteChatBindingStore(store.getDatabase()).get(repo, 'plans')?.taskId);
        expect(bound).toEqual([OURS, NODES].map(repo => chats[repo].at(-1)!.replace('queue_', '')));
    }, 60_000);

    it('creates the same chats from a message', async () => {
        await create(repoId => ({ repoId, text: 'Hello 😀'.repeat(40) }));
        await create(repoId => ({ repoId, text: 'Look', title: 'Own title', mode: 'CHAT_MODE_ASK', model: { provider: 'claude', model: 'claude-opus-4', effort: 'high' }, skills: ['impl', 'draft'] }));
        const { message } = await create(repoId => ({ repoId, attachments: [{ name: 'a.png', mimeType: 'image/png', data: PNG }, { name: 'b.bin', data: 'AAEC' }] }));
        expect(message.attachments).toMatchObject([{ name: 'a.png', data: PNG }, { name: 'b.bin', sizeBytes: '3' }]);
        // More than an ordinary call may send.
        await create(repoId => ({ repoId, text: 'Big', attachments: [{ name: 'big.txt', mimeType: 'text/plain', data: Buffer.alloc(3_000_000, 'a').toString('base64') }] }));
        // Outside any project.
        await create(() => ({ text: 'Anywhere' }), true);
    }, 60_000);

    it('gives a project one orchestrator, and threads after it', async () => {
        const made = [];
        for (const name of ['Same', 'Same']) {made.push((await call('ProjectService', 'CreateProject', { name, repoIds: [OURS] })).body.project.id);}
        projects = made;
        const first = await create((_, at) => ({ projectId: projects[at], text: 'Plan it', mode: 'CHAT_MODE_AUTOPILOT' }));
        expect(first.chat.kind).toBe('CHAT_KIND_PROJECT_CHAT');
        expect(first.task.payload).toMatchObject({ mode: 'ask', context: { orchestrator: true } });
        const parents = [OURS, NODES].map(repo => chats[repo].at(-1)!);
        const answers = await Promise.all([0, 1].map(at => oneAnswer(front.url, 'createChat', { projectId: projects[at], text: 'Do a part' }, at === 1)));
        answers.forEach(({ body, byFront }, at) => {
            expect(byFront).toBe(at === 0);
            expect((body as Loose).chat).toMatchObject({ kind: 'CHAT_KIND_THREAD', parentChatId: parents[at], projectId: projects[at], preview: 'Do a part' });
        });
    }, 60_000);

    it('starts failed chats again', async () => {
        const failed: Record<string, Loose> = {
            'queue_plain': { metadata: { provider: 'claude', model: 'claude-opus-4', reasoningEffort: 'high', commitChat: { commitHash: ' abc ', commitMessage: 'Fix', more: 1 } } },
            'queue_gone': { error: 'Model "old" is not available', metadata: { provider: 'copilot', model: 'old' } },
            'own-id': { status: 'cancelled', customTitle: 'Named', type: 'clarification', metadata: { ralph: { sessionId: 's' }, taskGroup: { id: 'g' }, mode: 'ralph' } },
        };
        for (const repo of [OURS, NODES]) {
            for (const [id, over] of Object.entries(failed)) {await addProcess(`${id}-${repo}`, repo, { status: 'failed', workingDirectory: path.join(root, repo), ...over });}
        }
        const linked = async (chatId: (repo: string, at: number) => string) => {
            const { chat, task } = await create((repo, at) => ({ retryChatId: chatId(repo, at) }));
            expect(task.payload.restartedFrom).toBeTruthy();
            for (const [at, repo] of [OURS, NODES].entries()) {
                const link = (await store.getProcess(chatId(repo, at)))?.metadata?.restartedAs as Loose | undefined;
                if (link) {expect(link).toEqual({ processId: chats[repo].at(-1), ...(task.payload.provider ? { provider: task.payload.provider } : {}) });}
            }
            return { chat, task };
        };
        for (const id of Object.keys(failed)) {
            await linked(repo => `${id}-${repo}`);
            expect((await store.getProcess(`${id}-${OURS}`))?.metadata).toHaveProperty('restartedAs');
        }
        // One that was stopped while it waited has no record, only its task.
        await create(repo => ({ task: { type: 'chat', repoId: repo, workingDirectory: path.join(root, repo), payload: { kind: 'chat', mode: 'ask', prompt: 'Stopped', provider: 'claude' }, config: { model: 'claude-opus-4', timeoutMs: 9000 } } }));
        const stopped = [OURS, NODES].map(repo => chats[repo].at(-1)!);
        for (const id of stopped) {expect((await call('ChatService', 'StopChat', { id })).status).toBe(200);}
        const { task } = await linked((_, at) => stopped[at]);
        expect(task).toMatchObject({ payload: { prompt: 'Stopped', provider: 'claude' }, config: { timeoutMs: 9000 } });
    }, 60_000);

    it('summarizes chats', async () => {
        for (const repo of [OURS, NODES]) {
            await addProcess(`queue_talk-${repo}`, repo, { title: 'A talk', conversationTurns: [
                { role: 'user', content: 'Why?', timestamp: new Date(1_790_000_000_000), turnIndex: 0, timeline: [] },
                { role: 'assistant', content: '😀'.repeat(2000), timestamp: new Date(1_790_000_001_000), turnIndex: 1, timeline: [] },
            ] });
        }
        const { task } = await create(repo => ({ projectId: repo, summarizeChatIds: [`talk-${repo}`, 'queue_unknown', `queue_plain-${repo}`], text: ' In short ' }));
        expect(task).toMatchObject({ display_name: 'Summarize 3 conversations', payload: { mode: 'ask' } });
        expect(task.payload.prompt).toContain('(turn 0): Why?');
    }, 60_000);

    it('refuses the same new chats with the same words', async () => {
        const chat = { type: 'chat', payload: { kind: 'chat', prompt: 'Hi' } };
        for (const request of [
            {}, { text: '  ' }, { text: 'Hi', projectId: 'unknown' }, { text: 'Hi', projectId: OURS },
            { text: 'Hi', attachments: [{ data: 'AAAA' }] }, { text: 'Hi', attachments: Array.from({ length: 11 }, () => ({ name: 'a' })) },
            { text: 'Hi', model: { auto: true } }, { text: 'Hi', model: { provider: 'nobody' } },
            { task: {} }, { task: { type: 'nothing' } },
            { task: { ...chat, payload: { ...chat.payload, mode: 'fast' } } }, { task: { ...chat, payload: { ...chat.payload, chatStyle: 'loud' } } },
            { task: { ...chat, config: { effortTier: 'most' } } }, { task: { ...chat, config: { prGate: true } } },
        ]) {await sameAnswer(front.url, 'createChat', request);}
        // Node trips over this one.
        const text = await oneAnswer(front.url, 'createChat', { task: { type: 'chat', payload: 'text' } });
        expect(text).toMatchObject({ status: 400, body: { message: 'payload must be an object' }, byFront: true });
        const other = { provider: 'codex' };
        for (const request of [
            { retryChatId: 'unknown' }, { retryChatId: `queue_plain-${OURS}`, model: { provider: 'nobody' } }, { retryChatId: chats[OURS].at(-1) },
            { retryChatId: `own-id-${OURS}`, model: other }, { retryChatId: `queue_plain-${OURS}`, model: other }, { retryChatId: `queue_talk-${OURS}` },
            { summarizeChatIds: ['unknown'], projectId: OURS }, { summarizeChatIds: ['a'] }, { summarizeChatIds: [' '], projectId: OURS },
            { summarizeChatIds: Array.from({ length: 21 }, () => 'a'), projectId: OURS },
        ]) {await sameAnswer(front.url, 'createChat', request);}
        // The quotas that choose a dream's provider are Node's.
        await sameAnswer(front.url, 'createChat', { task: { type: 'dream-run', payload: { workspaceId: OURS, trigger: 'manual', provider: 'nobody' } } });
    }, 60_000);

    /** Send the same message to a chat of each repo. */
    const send = (chat: (repo: string) => string, request: object) => act('SendMessage', chat, request);

    /** Ask the same of a chat of each repo, one through each server: the same answer, chat and queue after it. */
    async function act(method: string, chat: (repo: string) => string, request: object | ((id: string) => object)): Promise<{ status: number; codes: (string | null)[]; body: Loose; chat: Loose; task?: Loose }> {
        const sides = [];
        for (const repo of [OURS, NODES]) {
            const answer = await fetch(`${front.url}/rpc/coc.v1.ChatService/${method}${repo === NODES ? '?node' : ''}`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(typeof request === 'function' ? request(chat(repo)) : { [method === 'StopChat' ? 'id' : 'chatId']: chat(repo), ...request }),
            });
            const stored = await store.getProcess(chat(repo));
            const rows = store.getDatabase().prepare('SELECT status, priority, display_name, payload, config FROM queue_tasks').all() as Loose[];
            const task = rows.map(row => ({ ...row, payload: JSON.parse(row.payload), config: JSON.parse(row.config) })).find(row => row.payload.processId === chat(repo));
            const side = { status: answer.status, codes: ['coc-http-status', 'coc-error-code'].map(name => answer.headers.get(name)), body: await answer.json(), chat: stored, task };
            sides.push(alike(repo, JSON.parse(JSON.stringify(side, (key, value) => {
                if (key === 'id' && /^[0-9a-f]{12}$/.test(value)) {return 'row';}
                // How coc-server's own delivery knows a message again.
                if (key === 'deferredMessage' || (key === 'relayRequestId' && String(value).startsWith('pending:'))) {return undefined;}
                return typeof value === 'string' ? value.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'uuid').replace(/coc-(attach|images)-\w+/g, 'FOLDER') : value;
            }))));
        }
        expect(sides[0]).toEqual(sides[1]);
        return sides[0] as Awaited<ReturnType<typeof act>>;
    }

    it('sends the same messages to chats', async () => {
        const told = (id: string) => (repo: string) => `queue_${id}-${repo}`;
        const turns = [
            { role: 'user', content: 'Why?', timestamp: new Date(1_790_000_000_000), turnIndex: 0, timeline: [] },
            { role: 'assistant', content: 'So.', timestamp: new Date(1_790_000_001_000), turnIndex: 1, timeline: [] },
        ];
        const session = { sdkSessionId: 'session-1', conversationTurns: turns };
        const chat = async (id: string, over: Loose = {}) => {
            for (const repo of [OURS, NODES]) {await addProcess(told(id)(repo), repo, { ...session, workingDirectory: path.join(root, repo), ...over, metadata: { provider: 'claude', ...over.metadata } });}
            return told(id);
        };

        const plain = await chat('plain-send');
        const first = await send(plain, { text: 'Go on' });
        expect(first).toMatchObject({ status: 200, body: { message: { id: 't2', role: 'ROLE_USER' }, chat: { state: 'CHAT_STATE_WORKING' }, delivery: { delivery: 'queued', turnIndex: 2 } }, task: { payload: { prompt: 'Go on', mode: 'ask', provider: 'claude', historyCutoffTurnIndex: 2 } } });
        // The chat works now: the next one waits, and says so.
        const waiting = await send(plain, { text: 'And then?', delivery: 'DELIVERY_MODE_STEER', model: { effort: 'high' }, skills: ['impl', 'impl'] });
        expect(waiting).toMatchObject({ body: { message: { id: 'uuid' }, delivery: { turnIndex: -1 }, chat: { queued: [{}] } }, chat: { pendingMessages: [{ content: 'And then?', skillNames: ['impl'], reasoningEffort: 'high' }] } });
        expect((await send(plain, { text: 'Now you', model: { provider: 'codex' } })).codes).toEqual(['409', 'PROVIDER_SWITCH_REQUIRES_IDLE']);

        const files = await send(await chat('files-send'), { text: 'Look', deliveryOnly: true, attachments: [
            { name: 'a.png', mimeType: 'image/png', data: PNG }, { name: 'b.txt', mimeType: 'text/plain', data: 'aGk=' }, { name: 'c.txt', mimeType: 'text/plain', data: Buffer.from('long '.repeat(100)).toString('base64') },
        ] });
        expect(files.body).toEqual({ delivery: { processId: expect.any(String), turnIndex: 2, delivery: 'queued' } });
        expect(files.task).toMatchObject({ payload: { images: [`data:image/png;base64,${PNG}`], attachments: [{ displayName: 'a.png' }, {}, {}] } });
        await send(await chat('images-send'), { text: 'x'.repeat(20_000), options: { images: [`data:image/png;base64,${PNG}`, 'nothing'], optimisticId: 'mine' } });
        await send(await chat('demo-send'), { text: 'Demo', attachments: [{ name: 'demo.md', mimeType: 'text/markdown', data: 'aGk=' }], options: { browserDemo: { inputAllowed: false } } });

        const changed = await send(await chat('style-send', { metadata: { mode: 'plan' } }), { text: '/browser Do it', mode: 'CHAT_MODE_AUTOPILOT', model: { model: 'claude-opus-4' }, options: { chatStyle: 'terse', zebra: 1 } });
        expect(changed).toMatchObject({ chat: { metadata: { chatStyle: 'terse' } }, task: { payload: { mode: 'autopilot', chatStyle: 'terse' } } });
        expect(changed.chat.conversationTurns.at(-1).content).toContain('switched to autopilot');
        // A chosen model that cannot be the chat's agent's is refused; the chat and queue stay as they were.
        const wrong = await send(await chat('wrong-model-send'), { text: 'Hi', model: { model: 'gpt-5' } });
        expect(wrong.status).toBe(400);
        expect(JSON.stringify(wrong.body)).toContain("The model gpt-5 can't be used with Claude. Pick one of Claude's models, or leave the model out.");
        expect(wrong.task).toBeUndefined();
        expect(wrong.chat.conversationTurns).toHaveLength(2);
        await send(await chat('ralph-send', { metadata: { mode: 'ralph' } }), { text: 'Next', options: { chatStyle: 'human' } });
        const moved = await send(await chat('move-send', { status: 'cancelled', sdkSessionId: undefined }), { text: 'Hi', model: { provider: 'codex', model: 'gpt-5' } });
        expect(moved.task).toMatchObject({ payload: { provider: 'codex', model: 'gpt-5' } });
        const resumed = await send(await chat('stopped-send', { status: 'cancelled' }), { text: 'Hi' });
        expect(resumed.task).toMatchObject({ payload: { resumeSessionId: 'session-1' } });
        await send(await chat('running-send', { status: 'running' }), { text: 'Hi' });
        // The queue's prefix may be there without need.
        for (const repo of [OURS, NODES]) {await addProcess(`bare-send-${repo}`, repo, session);}
        expect((await send(repo => `queue_bare-send-${repo}`, { text: 'Hi', deliveryOnly: true })).status).toBe(200);
        expect((await send(repo => `queue_bare-send-${repo}`, { text: 'Hi' })).status).toBe(404);
    }, 120_000);

    /** A chat of each repo with a session and two turns. */
    async function talk(id: string, over: Loose = {}, message: Loose = {}): Promise<(repo: string) => string> {
        for (const repo of [OURS, NODES]) {
            await addProcess(`queue_${id}-${repo}`, repo, {
                sdkSessionId: 'session-1', workingDirectory: path.join(root, repo), ...over, metadata: { provider: 'claude', ...over.metadata },
                conversationTurns: [
                    { role: 'user', content: 'Why?', timestamp: new Date(1_790_000_000_000), turnIndex: 0, timeline: [], ...message },
                    { role: 'assistant', content: 'So.', timestamp: new Date(1_790_000_001_000), turnIndex: 1, timeline: [] },
                ],
            });
        }
        return repo => `queue_${id}-${repo}`;
    }

    it('stops the same chats', async () => {
        const pendingMessages = [
            { id: 'typed', content: 'And then?', createdAt: new Date(1_790_000_002_000).toISOString() },
            { id: 'told', content: 'A thread is done', relayRequestId: 'r', createdAt: new Date(1_790_000_003_000).toISOString() },
        ];
        const running = await act('StopChat', await talk('running-stop', { status: 'running', endTime: undefined, pendingMessages }), {});
        expect(running).toMatchObject({ status: 200, body: { chat: { state: 'CHAT_STATE_IDLE' }, restoredMessages: ['And then?'] }, chat: { status: 'cancelled', pendingMessages: [{ id: 'told' }] } });
        // A message it had started a turn for is stopped too.
        const asked = await talk('asked-stop');
        await send(asked, { text: 'Go on' });
        expect(await act('StopChat', asked, {})).toMatchObject({ status: 200, chat: { status: 'cancelled' } });
        expect((await act('StopChat', asked, {})).status).toBe(200);
        const done = await act('StopChat', await talk('done-stop'), {});
        expect(done).toMatchObject({ status: 200, chat: { status: 'completed' } });
        await act('StopChat', repo => `done-${repo}`, {});
        await sameAnswer(front.url, 'stopChat', { id: 'unknown' });
        await sameAnswer(front.url, 'stopChat', { id: 'queue_unknown' });
        await sameAnswer(front.url, 'stopChat', { id: 'unknown', forceFail: true });
        for (const reason of ['', 'Lost']) {
            const { codes, body } = await act('StopChat', done => `queue_done-stop-${done}`, { forceFail: true, reason });
            expect([codes, body.message]).toEqual([[null, null], 'Task not found or not running']);
        }
    }, 60_000);

    it('takes the same answers to questions', async () => {
        const question = (questionId: string, over: Loose = {}) => ({ batchId: 'one', questionId, question: `${questionId}?`, type: 'select', options: [{ label: 'Red', value: 'r' }, { label: 'Blue', value: 'b' }], detached: true, index: 0, batchSize: 1, askedAt: '2026-01-01T00:00:00.000Z', ...over });
        const pendingAskUser = [question('sure', { type: 'yes-no', options: undefined }), question('which')];
        const answers = [{ questionId: 'sure', options: ['Yes'] }, { questionId: 'which', options: ['Blue'] }];
        const both = await act('AnswerQuestion', await talk('both-ask', { pendingAskUser }), { answers });
        expect(both).toMatchObject({ status: 200 });
        expect(both.chat.pendingAskUser ?? []).toEqual([]);
        expect(both.task).toBeTruthy();
        expect(await act('AnswerQuestion', await talk('one-ask', { pendingAskUser: [question('which')] }), { questionId: 'which', answer: 'Green' })).toMatchObject({ status: 200 });
        const skipped = await act('AnswerQuestion', await talk('skip-ask', { pendingAskUser }), { answers: [{ questionId: 'which', skipped: true }] });
        expect(skipped.chat.pendingAskUser ?? []).toEqual([]);
        await act('AnswerQuestion', await talk('batch-ask', { pendingAskUser: [question('all', { type: 'multi-select' })] }), { batchId: 'one', answers: [{ questionId: 'all', options: ['Red'], note: 'Maybe' }] });

        const open = await talk('open-ask', { pendingAskUser: [...pendingAskUser, question('other', { batchId: 'two' }), question('long', { batchId: 'three', type: 'textarea' })] });
        for (const request of [
            {}, { questionId: 'gone', answer: 'x' }, { questionId: 'sure', answer: 'yes' }, { answers: [answers[0], { questionId: 'which' }] }, { answers: [answers[0], { questionId: 'other', text: 'x' }] },
            { answers: [{ questionId: 'gone', skipped: true }] }, { answers: [{ questionId: 'sure', skipped: true }, { questionId: 'other', skipped: true }] },
            { batchId: 'one' }, { batchId: 'gone', answers }, { batchId: 'one', answers: [{ questionId: 'sure', skipped: true, deferred: true }] },
            { batchId: 'three', answers: [{ questionId: 'long', options: ['a', 'b'] }] },
        ]) {
            const { status, chat } = await act('AnswerQuestion', open, request);
            expect([status >= 400, chat.pendingAskUser.length], JSON.stringify(request)).toEqual([true, 4]);
        }
        await sameAnswer(front.url, 'answerQuestion', { chatId: 'unknown', questionId: 'sure', answer: 'yes' });
    }, 60_000);

    it('records the same decisions, and tells the chats', async () => {
        const card = { question: 'Which way?', options: [{ label: 'Left', consequence: 'Go left' }, { label: 'Right', consequence: 'Go right' }], recommended: 0, state: 'open', createdAt: '2026-01-01T00:00:00.000Z' };
        const chat = await talk('decide', { decisions: [{ id: 'dec_1', ...card }, { id: 'dec_2', ...card }] });
        const first = await act('AnswerQuestion', chat, { questionId: 'dec_1', answer: 'Right' });
        expect(first).toMatchObject({ status: 200, chat: { decisions: [{ state: 'answered', chosen: 1 }, { state: 'open' }] }, task: { payload: { prompt: 'Decision: Which way? → Right' } } });
        // The chat works now: the next one waits.
        const second = await act('AnswerQuestion', chat, { questionId: 'dec_2', answers: [{ options: ['Left'] }] });
        expect(second).toMatchObject({ status: 200, chat: { pendingMessages: [{ content: 'Decision: Which way? → Left' }] } });
        for (const request of [{ questionId: 'dec_1', answer: 'Left' }, { questionId: 'dec_2', answer: 'Up' }, { questionId: 'dec_1' }, { questionId: 'dec_3', answer: 'Left' }]) {
            expect((await act('AnswerQuestion', chat, request)).status).toBeGreaterThanOrEqual(400);
        }
    }, 60_000);

    it('compacts chats and tries them again alike', async () => {
        const busy = await talk('busy-compact');
        await send(busy, { text: 'Go on' });
        const queued = await act('CompactChat', busy, { instructions: ' Briefly ' });
        expect(queued).toMatchObject({ status: 200, body: { state: 'COMPACT_STATE_QUEUED' }, chat: { metadata: { compaction: { state: 'queued', customInstructions: 'Briefly' } } } });
        await act('CompactChat', busy, {});
        expect(await act('CompactChat', busy, { cancel: true })).toMatchObject({ status: 200, body: { state: 'COMPACT_STATE_CANCELLED' } });
        expect((await act('CompactChat', busy, { cancel: true })).codes[1]).toBe('COMPACTION_NOT_QUEUED');
        // It has no session to compact, which is no fault of the request.
        expect((await act('CompactChat', await talk('new-compact', { sdkSessionId: undefined }), {})).body.code).toBe('failed_precondition');
        await sameAnswer(front.url, 'compactChat', { chatId: 'unknown' });
        await sameAnswer(front.url, 'compactChat', { chatId: 'unknown', cancel: true });

        expect((await act('RetryNow', await talk('no-retry', { status: 'failed' }), {})).body.code).toBe('failed_precondition');
        const resumes = await talk('retry', { status: 'failed', metadata: { restartResume: { wakeupId: 'gone', firesAt: '2030-01-01T00:00:00.000Z', attempt: 1 } } });
        for (const repo of [OURS, NODES]) {
            expect(await call('ChatService', 'RetryNow', { chatId: resumes(repo) }, repo === NODES)).toMatchObject({ status: 200, body: { chat: { id: resumes(repo) } } });
            // The resume goes to the chat shortly after.
            await vi.waitFor(async () => expect((await store.getProcess(resumes(repo)))?.pendingMessages).toMatchObject([{ context: { source: 'wakeup' } }]), 10_000);
        }
        await sameAnswer(front.url, 'retryNow', { chatId: 'unknown' });
    }, 60_000);

    /** A chat whose message can be taken back. */
    const rewindable = (id: string, message: Loose = {}) => talk(id, { sdkSessionId: CLAUDE_SESSION }, { sdkEventId: 'u2', ...message });

    /** UpdateChat of a chat of each repo. */
    const edit = (chat: (repo: string) => string, fields: object, updateMask: string, more: object = {}) =>
        act('UpdateChat', chat, id => ({ chat: { id, ...fields }, updateMask, ...more }));

    it('changes the same settings of chats', async () => {
        const chat = await talk('settings');
        const both = await edit(chat, { title: ' Mine ', pinned: true, metadata: { zebra: 1, apple: { b: 1, a: 2 } } }, 'title,pinned,metadata');
        expect(both).toMatchObject({ status: 200, body: { chat: { title: 'Mine', pinned: true } }, chat: { metadata: { zebra: 1, apple: { a: 2, b: 1 } } } });
        expect((await edit(chat, { autoCompact: { enabled: true, thresholdTokens: '50000' } }, 'autoCompact')).status).toBe(200);
        await edit(chat, { autoCompact: { enabled: true, thresholdTokens: '-1' } }, 'autoCompact');
        await edit(chat, {}, 'autoCompact.paused');
        await edit(chat, { autoCompact: { pausedReason: 'still' } }, 'autoCompact.paused');
        const pad = await edit(chat, { pad: { rows: [{ key: 'Branch', value: 'main' }], note: 'Mind the gap' }, state: 'CHAT_STATE_DONE' }, 'pad,state');
        expect(pad).toMatchObject({ status: 200, body: { chat: { state: 'CHAT_STATE_DONE', pad: { rows: [{ key: 'Branch', value: 'main' }], note: 'Mind the gap' } } } });
        // Someone else changed it meanwhile.
        expect((await edit(chat, { pad: { note: 'Old' } }, 'pad', { padRevision: '7' })).body.code).toBe('aborted');
        await edit(chat, { pad: { rows: [{ key: '', value: 'x' }] } }, 'pad', { padRevision: '1' });
        for (const mask of ['restartResume', 'usageLimit']) {expect((await edit(chat, {}, mask)).body.code).toBe('failed_precondition');}
        await edit(chat, { restartResume: {}, usageLimit: {} }, 'restartResume,usageLimit');
        const waits = await talk('waits', { metadata: { restartResume: { wakeupId: 'gone', firesAt: '2030-01-01T00:00:00.000Z', attempt: 1 } } });
        await edit(waits, {}, 'restartResume');

        const noted = await talk('noted', { metadata: { payload: { context: { noteChat: { notePath: 'a.md' } } } } });
        await edit(noted, { note: { path: 'plans/b.md', title: 'B' } }, 'note');
        await edit(noted, { note: { path: 'plans/c.md' }, unread: true }, 'note,unread');
        await edit(chat, { note: { path: 'b.md' } }, 'note');
        await edit(repo => `queue_unknown-${repo}`, { note: { path: 'b.md' } }, 'note');
    }, 60_000);

    it('moves the same chats', async () => {
        for (const [id, fields, mask] of [
            ['out', {}, 'repoId'], ['out-named', { title: 'Moved' }, 'projectId,title'],
        ] as const) {
            const chat = await talk(id);
            const moved = [];
            for (const repo of [OURS, NODES]) {
                const { status, body } = await call('ChatService', 'UpdateChat', { chat: { id: chat(repo), ...fields }, updateMask: mask }, repo === NODES);
                expect(status, JSON.stringify(body)).toBe(200);
                expect(body.chat.id).not.toBe(chat(repo));
                expect(await store.getProcess(chat(repo))).toMatchObject({ archived: true });
                moved.push(JSON.parse(JSON.stringify(alike(repo, body)).replaceAll(body.chat.id, 'COPY')));
            }
            expect(moved[0]).toEqual(moved[1]);
        }
        // Already there.
        const stays = await talk('stays');
        for (const repo of [OURS, NODES]) {
            expect(await call('ChatService', 'UpdateChat', { chat: { id: stays(repo), repoId: repo }, updateMask: 'repoId' }, repo === NODES)).toMatchObject({ status: 200, body: { chat: { id: stays(repo) } } });
        }
        await edit(stays, { projectId: 'unknown' }, 'projectId');
        await edit(stays, { repoId: 'unknown' }, 'repoId');
        await edit(await talk('busy-move', { status: 'running', endTime: undefined }), {}, 'projectId');
    }, 60_000);

    it('refuses the same changes of a chat with the same words', async () => {
        const id = `queue_settings-${OURS}`;
        for (const [chat, updateMask] of [
            [{}, 'title'], [{ id }, ''], [{ id }, 'title,kind,preview'], [{ id }, 'queue.nothing'], [{ id }, 'note'], [{ id, state: 'CHAT_STATE_WORKING' }, 'state,pad'],
            [{ id }, 'projectId,repoId'], [{ id: 'unknown' }, 'pad'], [{ id: 'unknown' }, 'title'], [{ id: 'unknown' }, 'queue.provider'], [{ id }, 'queue.provider,title'],
        ] as [object, string][]) {await sameAnswer(front.url, 'updateChat', { chat, updateMask });}
        await sameAnswer(front.url, 'updateChat', {});
    }, 60_000);

    it('gives a waiting chat the same provider', async () => {
        const chat = await talk('provider');
        await send(chat, { text: 'Go on' });
        for (const provider of ['copilot', 'codex', 'nobody', '']) {await edit(chat, { queue: { provider } }, 'queue.provider');}
        const created = [];
        for (const repo of [OURS, NODES]) {
            await addTask(repo, { type: 'chat', payload: { kind: 'chat', mode: 'ask', prompt: 'Who?', provider: 'claude' } });
            const { status, body } = await call('ChatService', 'UpdateChat', { chat: { id: chats[repo].at(-1), title: 'Named', queue: { provider: 'copilot' } }, updateMask: 'queue.provider' }, repo === NODES);
            expect(status, JSON.stringify(body)).toBe(200);
            created.push(alike(repo, body));
        }
        expect(created[0]).toEqual(created[1]);
    }, 60_000);

    it('forks the same chats', async () => {
        const chat = await talk('fork', { sdkSessionId: undefined });
        await act('ForkChat', chat, { messageId: 't0' });
        await act('ForkChat', chat, { messageId: 'gone' });
        await act('ForkChat', chat, { messageId: 't1' });
        await act('ForkChat', chat, {});
        await act('ForkChat', await talk('running-fork', { status: 'running', endTime: undefined }), {});
        await sameAnswer(front.url, 'forkChat', { chatId: 'unknown' });
    }, 60_000);

    it('deletes the same messages', async () => {
        const pendingMessages = [{ id: 'typed', content: 'And then?', createdAt: new Date(1_790_000_002_000).toISOString() }];
        const waiting = await act('DeleteMessage', await talk('waiting-delete', { status: 'running', endTime: undefined, pendingMessages }), { messageId: 'typed' });
        expect(waiting).toMatchObject({ status: 200, body: { text: 'And then?' } });
        expect(waiting.chat.pendingMessages ?? []).toEqual([]);
        const chat = await talk('delete');
        for (const request of [{}, { messageId: 'gone' }, { messageId: 'gone', workspaceId: OURS }, { messageId: 't9' }, { messageId: 't1' }]) {
            expect((await act('DeleteMessage', chat, request)).status, JSON.stringify(request)).toBeGreaterThanOrEqual(400);
        }
        const removed = await act('DeleteMessage', await rewindable('rewind-delete'), { messageId: 't0' });
        expect(removed).toMatchObject({ status: 200, body: { text: 'Why?', messagesRemoved: 2 } });
        await act('DeleteMessage', await talk('running-delete', { status: 'running', endTime: undefined }), { messageId: 't0' });
        await sameAnswer(front.url, 'deleteMessage', { chatId: 'unknown', messageId: 't0' });
        await sameAnswer(front.url, 'deleteMessage', { messageId: 't0' });
    }, 60_000);

    it('edits the same messages', async () => {
        const file = '<attached_file name="a.txt" type="text/plain" size="2">\nhi\n</attached_file>';
        const change = (chat: (repo: string) => string, id: string, text: string, updateMask = 'text') =>
            act('UpdateMessage', chat, chatId => ({ message: { id, chatId, parts: [{ text }] }, updateMask }));
        const chat = await rewindable('edit');
        expect((await change(await talk('fixed-edit'), 't0', 'Hi')).codes[1]).toBe('TURN_NOT_REWINDABLE');
        for (const [id, text, mask] of [['t0', ' '], ['t1', 'Hi'], ['t9', 'Hi'], ['gone', 'Hi'], ['t0', 'Hi', 'text,pinned'], ['t0', 'Hi', 'text,role'], ['t0', 'Hi', '']]) {
            const { status, chat: kept } = await change(chat, id, text, mask);
            expect([status >= 400, kept.conversationTurns.length], JSON.stringify([id, text, mask])).toEqual([true, 2]);
        }
        const edited = await change(chat, 't0', 'Why not?');
        expect(edited).toMatchObject({ status: 200, body: { message: { id: 't0', parts: [{ text: 'Why not?' }] }, chat: { state: 'CHAT_STATE_WORKING' } }, chat: { conversationTurns: [{ content: expect.stringMatching(/Why not\?$/) }] }, task: { payload: { prompt: 'Why not?' } } });
        // It keeps its files and images, also when it has no text.
        const image = `data:image/png;base64,${PNG}`;
        for (const [id, content, text] of [['file-edit', `Look\n\n${file}`, 'See'], ['file-retry', file, ''], ['image-retry', '', '']]) {
            const kept = await rewindable(id, { content, images: [image] });
            const { status, chat: after, task } = await change(kept, 't0', text);
            expect(task?.payload.images, id).toEqual([image]);
            expect([status, after.conversationTurns.length], id).toEqual([200, 1]);
            expect(after.conversationTurns[0].content).toContain(content && file);
            expect(after.conversationTurns[0].images).toEqual([image]);
        }
        await sameAnswer(front.url, 'updateMessage', { message: { id: 't0', chatId: 'unknown', parts: [{ text: 'Hi' }] }, updateMask: 'text' });
        await sameAnswer(front.url, 'updateMessage', { message: { id: 't0', chatId: 'unknown' }, updateMask: 'role' });
    }, 60_000);

    it('sends a message with a key once', async () => {
        const id = 'queue_once';
        await addProcess(id, OURS, { sdkSessionId: 'session-1' });
        const request = { chatId: id, text: 'Only once', idempotencyKey: 'key' };
        const [one, two] = await Promise.all([call('ChatService', 'SendMessage', request), call('ChatService', 'SendMessage', request)]);
        const three = await call('ChatService', 'SendMessage', request);
        expect([two, three]).toEqual([one, one]);
        expect((await store.getProcess(id))?.conversationTurns).toHaveLength(1);
        await call('ChatService', 'SendMessage', { ...request, idempotencyKey: 'other' });
        expect((await store.getProcess(id))?.pendingMessages).toHaveLength(1);
    }, 60_000);

    it('refuses the same messages with the same words', async () => {
        const stopped = { metadata: { stoppedChatResume: { resumable: false, reason: 'strict-resume-failed' } } };
        for (const repo of [OURS, NODES]) {
            await addProcess(`refuses-${repo}`, repo);
            await addProcess(`lost-${repo}`, repo, stopped);
            await addProcess(`stopped-${repo}`, repo, { status: 'cancelled' });
        }
        for (const [chat, request, code] of [
            ['unknown', { text: 'Hi' }], ['unknown', { text: 'Hi', deliveryOnly: true }, 'NOT_FOUND'], ['refuses', { text: 'Hi', workspaceId: 'elsewhere' }, 'NOT_FOUND'],
            ['refuses', { text: ' ' }], ['refuses', { attachments: [{ name: 'a.txt', data: 'aGk=' }] }, 'MISSING_FIELDS'], ['refuses', { text: 'Hi', attachments: [{ data: 'aGk=' }] }],
            ['refuses', { text: 'Hi', model: { provider: 'nobody' } }, 'INVALID_PROVIDER'], ['refuses', { text: 'Hi', options: { deliveryMode: 'later' } }, 'BAD_REQUEST'],
            ['refuses', { text: 'Hi', options: { chatStyle: 'loud' } }, 'BAD_REQUEST'], ['refuses', { text: 'Hi', options: { browserDemo: { inputAllowed: true } } }, 'BAD_REQUEST'],
            ['refuses', { text: 'Hi', options: { modeBoundary: true } }, 'BAD_REQUEST'], ['lost', { text: 'Hi' }, 'SESSION_NOT_RESUMABLE'], ['stopped', { text: 'Hi' }, 'SESSION_NOT_RESUMABLE'],
        ] as [string, object, string?][]) {
            const { status, codes, body } = await send(repo => `${chat}-${repo}`, request);
            expect([status >= 400, codes[1]], JSON.stringify([chat, request, body])).toEqual([true, code ?? null]);
        }
    }, 60_000);

    it('ends the running tasks alike', async () => {
        await call('ChatService', 'UpdateQueue', { clearQueued: true });
        await call('ChatService', 'UpdateQueue', { controls: {}, updateMask: 'paused,autopilotPaused,taskDelayMinutes,autopilotTaskDelayMinutes' });
        await sameAnswer(front.url, 'updateQueue', { repoId: OURS, failRunning: true });
        const sides = [];
        for (const [at, failReason] of ['Lost', 'Lost', '', ''].entries()) {
            const repo = `ws-ends-${at}`;
            const [beat, next] = ['beat', 'next'].map(file => path.join(root, `${repo}-${file}`));
            chats[repo] = [];
            fs.mkdirSync(path.join(root, repo));
            expect((await call('ProjectService', 'CreateRepo', { id: repo, rootPath: path.join(root, repo), name: 'ends' })).status).toBe(200);
            await addTask(repo, { type: 'run-script', displayName: 'Long', payload: { kind: 'run-script', script: `"${process.execPath}" -e "let beat = 0; setInterval(() => require('fs').writeFileSync(process.argv[1], String(++beat)), 20)" "${beat}"` } });
            const id = chats[repo].at(-1)!;
            // Runs once the first has ended, and writes whether that one still beats.
            await addTask(repo, { type: 'run-script', displayName: 'Next', payload: { kind: 'run-script', script: `"${process.execPath}" -e "const beat = () => require('fs').readFileSync(process.argv[1], 'utf8'); const was = beat(); setTimeout(() => require('fs').writeFileSync(process.argv[2], String(was !== beat())), 500)" "${beat}" "${next}"` } });
            const status = () => (store.getDatabase().prepare('SELECT status, error FROM queue_tasks WHERE id = ?').get(id.replace('queue_', '')) as Loose);
            await vi.waitFor(() => expect(status().status).toBe('running'), 20_000);
            await vi.waitFor(async () => expect((await store.getProcess(id))?.status).toBe('running'), 20_000);
            await vi.waitFor(() => expect(fs.readFileSync(beat, 'utf8')).toMatch(/^\d+$/), 20_000);
            expect(fs.existsSync(next)).toBe(false);
            const { status: code, body } = await call('ChatService', 'UpdateQueue', { repoId: repo, failRunning: true, failReason }, at % 2 === 1);
            expect([code, body.failed]).toEqual([200, 1]);
            await vi.waitFor(() => expect(status().status).toBe('failed'), 10_000);
            await vi.waitFor(() => expect(fs.readFileSync(next, 'utf8')).toBe('false'), 20_000);
            const chat = await store.getProcess(id);
            sides.push({ task: status(), chat: [chat?.status, chat?.error] });
        }
        expect(sides[0]).toEqual(sides[1]);
        expect(sides[2]).toEqual(sides[3]);
        expect(sides[0]).toMatchObject({ task: { status: 'failed' }, chat: ['failed', 'Lost'] });
    }, 120_000);
});
