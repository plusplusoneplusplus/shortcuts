/**
 * The link that keeps coc-server's task queues equal to Node's
 * (`queue/queue-link.ts`), against a stand-in for coc-server's internal
 * channel. What coc-server does with the changes is tested in Rust
 * (`task_queues.rs`) and with both servers in `rust-front-queue.conformance`.
 */
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureInternalChannel } from '@plusplusoneplusplus/coc-native';
import { CancellationError } from '@plusplusoneplusplus/coc-core/runtime/cancellation';
import { QueueExecutor, RepoQueueRegistry, TaskQueueManager, type CreateTaskInput, type TaskExecutionResult } from '@plusplusoneplusplus/forge';
import { QueueLink } from '../../src/server/queue/queue-link';

interface Op { queue: number; seq: number; repoId: string; rootPath: string; op: string; args: string; made?: string; now: number }

const chat = (id: string): CreateTaskInput => ({
    id, type: 'chat', priority: 'normal', repoId: 'repo', processId: `queue_${id}`, payload: { kind: 'chat', prompt: 'hi' }, config: {},
});

describe('QueueLink', () => {
    let server: http.Server;
    let batches: Op[][];
    /** What the channel answers; the calls wait while it is a promise. */
    let answer: () => object | Promise<object>;
    let registry: RepoQueueRegistry;
    let link: QueueLink;
    let queue: TaskQueueManager;

    beforeEach(async () => {
        batches = [];
        answer = () => ({ result: null });
        server = http.createServer((req, res) => {
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', async () => {
                batches.push((JSON.parse(body) as { ops: Op[] }).ops);
                const result = await answer();
                res.writeHead('error' in result ? 500 : 200, { 'content-type': 'application/json', 'x-coc-internal-version': '1' });
                res.end(JSON.stringify(result));
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        configureInternalChannel({ port: (server.address() as AddressInfo).port, secret: 'secret' });
        registry = new RepoQueueRegistry({ maxHistorySize: 7, clock: () => link.clock() });
        link = new QueueLink(registry, { maxHistorySize: 7, repoIdOf: () => 'repo' });
        queue = registry.getQueueForRepo('/repo');
        await link.stored();
        expect(sent()).toEqual([['open', 7]]);
    });
    afterEach(async () => {
        configureInternalChannel(undefined);
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    });

    /** Each change sent since the last look, as [name, ...arguments]. */
    const sent = (): unknown[][] => batches.splice(0).flat().map(({ op, args }) => [op, ...JSON.parse(args) as unknown[]]);

    it('sends the changes of one turn together, in order, with the time and ids they used', async () => {
        const { id: _, ...unnamed } = chat('x');
        const id = queue.enqueue(unnamed);
        const marker = queue.insertPauseMarker(0, undefined, 'autopilot');
        queue.updateTask(id, { displayName: 'New', folderPath: undefined });
        queue.freezeTask(id);
        await link.stored();
        expect(batches).toHaveLength(1);
        const [ops] = batches;
        expect(ops.map(({ op, seq, made }) => [op, seq, made])).toEqual([
            ['enqueue', 2, id], ['insertPauseMarker', 3, marker], ['updateTask', 4, undefined], ['freezeTask', 5, undefined],
        ]);
        expect(ops[0].now).toBe(queue.getTask(id)!.createdAt);
        expect(ops[0]).toMatchObject({ queue: 1, repoId: 'repo', rootPath: path.resolve('/repo') });
        expect(sent()).toEqual([
            ['enqueue', JSON.parse(JSON.stringify(unnamed))], ['insertPauseMarker', 0, null, 'autopilot'],
            ['updateTask', id, { displayName: 'New' }, ['folderPath']], ['freezeTask', id],
        ]);
    });

    it('names a task instead of sending it, and sends what a run learned about its own', async () => {
        queue.enqueue(chat('a'));
        const task = queue.markStarted('a')!;
        queue.beginExecution(task);
        const result = { success: false, result: { stdout: 'partial', stderr: 'details', exitCode: 3 } };
        queue.amendTask(task, { config: { model: 'm' }, result });
        queue.replaceBotControl('a', undefined, { state: 'x' } as never);
        queue.markFailed('a', new Error('broken'));
        await link.stored();
        expect(sent().slice(1)).toEqual([
            ['markStarted', 'a'], ['beginExecution', 'a'], ['amendTask', 'a', { processId: 'queue_a', config: { model: 'm' }, result }],
            ['replaceBotControl', 'a', { state: 'x' }], ['markFailed', 'a', 'broken'],
        ]);
        expect(queue.getTask('a')?.result).toEqual(result);
        // The id has a new task: the finished one is not the one coc-server would find.
        queue.enqueue(chat('a'));
        queue.amendTask(task, { config: { model: 'late' } });
        await link.stored();
        expect(sent().map(([op]) => op)).toEqual(['enqueue']);
    });

    it('sends what a listener changes after the change it heard of, and nothing for a refused one', async () => {
        queue.once('taskAdded', () => queue.pause());
        queue.enqueue(chat('a'));
        expect(() => queue.freezeTask('a', -1 as never)).toThrow();
        queue.enterDrainMode();
        expect(() => queue.enqueue(chat('b'))).toThrow();
        await link.stored();
        expect(sent().map(([op]) => op)).toEqual(['enqueue', 'pause', 'enterDrainMode']);
    });

    it('sends a task that stayed in the queue although a listener threw, not one that was taken back', async () => {
        queue.once('taskAdded', () => { throw new Error('observer'); });
        expect(() => queue.enqueue(chat('kept'))).toThrow('observer');
        queue.once('change', () => { throw new Error('refused'); });
        expect(() => queue.enqueue(chat('gone'))).toThrow('refused');
        expect(queue.getQueued().map(({ id }) => id)).toEqual(['kept']);
        await link.stored();
        expect(sent().map(([op, task]) => [op, (task as { id: string }).id])).toEqual([['enqueue', 'kept']]);
    });

    it('says when a change was not stored, and sends it again', async () => {
        answer = () => { answer = () => ({ result: null }); return { error: { code: 'internal', message: 'disk full' } }; };
        queue.pause();
        await expect(link.stored()).rejects.toThrow('disk full');
        await link.stored();
        expect(batches.map(ops => ops.map(({ op, seq }) => [op, seq]))).toEqual([[['pause', 2]], [['pause', 2]]]);
    });

    it('waits only for the changes made before', async () => {
        let first!: (value: object) => void;
        answer = () => { answer = () => new Promise(() => undefined); return new Promise(resolve => { first = resolve; }); };
        queue.pause();
        const stored = link.stored();
        await vi.waitFor(() => expect(batches).toHaveLength(1));
        queue.resume();
        first({ result: null });
        await stored;
        await vi.waitFor(() => expect(batches).toHaveLength(2));
    });

    it('sends a moved repo, with a queue or without', async () => {
        registry.relocateRepo('/repo', '/moved');
        link.repoPathChanged('repo', '/moved');
        link.repoPathChanged('other', '/other');
        queue.pause();
        await link.stored();
        expect(batches.flat().map(({ queue, seq, op, repoId, rootPath }) => [queue, seq, op, repoId, rootPath])).toEqual([
            [0, 1, 'moved', 'repo', '/moved'], [0, 2, 'moved', 'other', '/other'], [1, 2, 'pause', 'repo', path.resolve('/moved')],
        ]);
    });

    it('sends nothing once it is closed', async () => {
        queue.pause();
        await link.close();
        queue.resume();
        await link.stored();
        expect(sent()).toEqual([['pause']]);
        expect(queue.isPaused()).toBe(false);
    });

    describe('starting what coc-server picks', () => {
        let ran: string[];
        let finish: (result: TaskExecutionResult) => void;
        let executor: QueueExecutor;

        beforeEach(async () => {
            ran = [];
            executor = new QueueExecutor(queue, {
                execute: task => { ran.push(task.id); return new Promise(resolve => { finish = resolve; }); },
            }, { dispatcher: link.dispatcher(queue), initialDelayMs: 40, sharedConcurrency: 3 });
            link.runWith(queue, executor);
            queue.enqueue(chat('a'));
            await link.stored();
            expect(sent()).toEqual([['startProcessing', 40, 3, 1], ['enqueue', JSON.parse(JSON.stringify(chat('a')))]]);
        });
        afterEach(() => executor.dispose());

        /** The lines `run-task` sends for a task, as they come; nothing when it was refused. */
        const run = (task: string): object[] | undefined => {
            const lines: object[] = [];
            return link.runTask({ queue: 1, task }, line => lines.push(line as object)) && lines;
        };

        it('starts nothing by itself, and the picked task only once it is stored as running', async () => {
            await new Promise(resolve => setTimeout(resolve, 200));
            expect(run('a')).toBeUndefined();
            let store!: (value: object) => void;
            answer = () => { answer = () => ({ result: null }); return new Promise(resolve => { store = resolve; }); };
            const started = link.startNext({ queue: 1, seen: 3, item: 'a' });
            await vi.waitFor(() => expect(batches).toHaveLength(1));
            expect(sent()).toEqual([['markStarted', 'a']]);
            expect(run('a')).toBeUndefined();
            store({ result: null });
            expect(await started).toEqual({ started: true });
            const lines = run('a');
            expect(run('a')).toBeUndefined();
            await vi.waitFor(() => expect(ran).toEqual(['a']));
            finish({ success: true, result: { text: 'done' } });
            await vi.waitFor(() => expect(lines).toEqual([{ outcome: 'done', result: '{"text":"done"}' }]));
            await link.stored();
            expect(sent()).toEqual([['beginExecution', 'a'], ['endExecution', 'a']]);
            // Ending it is coc-server's to do.
            expect(queue.getRunning()).toHaveLength(1);
        });

        it('stores failed script output before sending the failure to coc-server', async () => {
            await link.startNext({ queue: 1, seen: 3, item: 'a' });
            const lines = run('a');
            await vi.waitFor(() => expect(ran).toEqual(['a']));
            await link.stored();
            sent();
            let store!: (value: object) => void;
            answer = () => { answer = () => ({ result: null }); return new Promise(resolve => { store = resolve; }); };
            const result = { success: false, result: { stdout: 'partial', stderr: 'details', exitCode: 3 } };
            queue.amendTask(queue.getTask('a')!, { result });
            finish({ success: false, result, error: new Error('Exit code 3') });
            await vi.waitFor(() => expect(store).toBeTypeOf('function'));
            expect(lines).toEqual([]);
            store({ result: null });
            await vi.waitFor(() => expect(lines).toEqual([{ outcome: 'failed', message: 'Exit code 3' }]));
            expect(sent()).toEqual([
                ['amendTask', 'a', { processId: 'queue_a', result }], ['endExecution', 'a'],
            ]);
        });

        it('says why a task failed, and that one was cancelled', async () => {
            await link.startNext({ queue: 1, seen: 3, item: 'a' });
            const failed = run('a');
            await vi.waitFor(() => expect(ran).toEqual(['a']));
            finish({ success: false, error: new Error('no such folder') });
            await vi.waitFor(() => expect(failed).toEqual([{ outcome: 'failed', message: 'no such folder' }]));
            queue.markRetry('a', true);
            await link.stored();
            const { seq } = batches.flat().at(-1)!;
            await link.startNext({ queue: 1, seen: seq, item: 'a' });
            const cancelled = run('a');
            await vi.waitFor(() => expect(ran).toEqual(['a', 'a']));
            finish({ success: false, error: new CancellationError() });
            await vi.waitFor(() => expect(cancelled).toEqual([{ outcome: 'cancelled' }]));
        });

        it('does not run a task that was stopped after it started, and keeps no mark of the stop', async () => {
            await link.startNext({ queue: 1, seen: 3, item: 'a' });
            executor.cancelTask('a');
            expect(run('a')).toBeUndefined();
            expect(executor.isTaskCancelled('a')).toBe(false);
            expect(ran).toEqual([]);
        });

        it('refuses a decision made before a newer change, for a task that is gone, and once it stopped', async () => {
            expect(await link.startNext({ queue: 9, seen: 3, item: 'a' })).toBeUndefined();
            queue.moveToTop('a');
            expect(await link.startNext({ queue: 1, seen: 3, item: 'a' })).toEqual({ started: false });
            queue.cancelTask('a');
            await link.stored();
            const { seq } = batches.flat().at(-1)!;
            expect(await link.startNext({ queue: 1, seen: 3, item: 'a' })).toEqual({ started: false });
            expect(await link.startNext({ queue: 1, seen: seq, item: 'a' })).toEqual({ started: false });
            queue.enqueue(chat('b'));
            executor.stop();
            await link.stored();
            expect(sent().at(-1)).toEqual(['stopProcessing']);
            expect(await link.startNext({ queue: 1, seen: seq + 2, item: 'b' })).toEqual({ started: false });
            expect(ran).toEqual([]);
        });

        it('does not run a task that could not be stored as running', async () => {
            answer = () => { answer = () => ({ result: null }); return { error: { code: 'internal', message: 'disk full' } }; };
            expect(await link.startNext({ queue: 1, seen: 3, item: 'a' })).toEqual({ started: true, error: expect.stringContaining('disk full') });
            expect(run('a')).toBeUndefined();
            expect(ran).toEqual([]);
        });

        it('acts on a pause marker, and ends a pause whose time has come', async () => {
            const marker = queue.insertPauseMarker(-1);
            await link.stored();
            batches = [];
            expect(await link.startNext({ queue: 1, seen: 4, item: marker })).toEqual({ started: true });
            expect(sent()).toEqual([['removePauseMarker', marker], ['pause']]);
            queue.resume();
            queue.pause(Date.now() + 30);
            await link.stored();
            await new Promise(resolve => setTimeout(resolve, 40));
            batches = [];
            expect(await link.startNext({ queue: 1, seen: 8, item: null })).toEqual({ started: false });
            await link.stored();
            expect(sent()).toEqual([['resume']]);
        });
    });
});
