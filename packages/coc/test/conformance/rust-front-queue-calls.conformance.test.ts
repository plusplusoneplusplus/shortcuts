/**
 * GetQueue, UpdateQueue, UpdateChat's `queue.*` fields, DeleteChat and
 * StopChat of a waiting chat answered by coc-server while it owns the task queues. Reads are compared with Node's
 * answers byte for byte. A change is made by coc-server in one repo and by
 * Node (`?node`) in another with the same tasks, and both must end up alike.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { NoteChatBindingStore } from '@plusplusoneplusplus/coc-native';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';
import { sameAnswer, type ChatMethod } from './front-parity';

type Loose = Record<string, any>;

const why = rustFrontUnavailable();
/** The repo coc-server changes, and the one Node does. */
const [OURS, NODES] = ['ws-ours', 'ws-node'];
const HOUR = 3_600_000;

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
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_QUEUE: 'server', COC_SERVICE_OWNER_CHAT_SERVICE: 'server' });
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
        await sameAnswer(front.url, 'stopChat', { id: 'unknown' }, false);
        await sameAnswer(front.url, 'stopChat', { id: `done-${OURS}` }, false);
        await sameAnswer(front.url, 'stopChat', { id: chats[OURS][0], forceFail: true }, false);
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

    it('leaves the end of running tasks to Node', async () => {
        await sameAnswer(front.url, 'updateQueue', { repoId: OURS, failRunning: true }, false);
    }, 60_000);
});
