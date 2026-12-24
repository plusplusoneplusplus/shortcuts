/**
 * Ralph sessions on AutomationService (the list, one with its journal, and the
 * actions on one) answered by coc-server while it owns the task queues. Reads
 * are compared with Node's answers byte for byte. An action is done by
 * coc-server on one session and by Node (`?node`) on its twin, and both must
 * give the same answer, session files, tasks, chats and page updates.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { encodeAutomationId, EventService, WatchRequestSchema } from '@plusplusoneplusplus/coc-api';
import { NativeDatabase, RalphSessionStore, type RalphSessionRecord } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

type Loose = Record<string, any>;

const why = rustFrontUnavailable();
const [REPO, TREE, OTHER] = ['ws-ralph', 'ws-tree', 'ws-elsewhere'];
/** coc-server acts on the first session of a pair, Node on the second. */
const SIDES = ['ours', 'node'];
const AT = '2026-12-01T10:00:00.000Z';

const iteration = (n: number, id: string, over: Loose = {}): Loose => ({
    iteration: n, loopIndex: 1, taskId: `t${n}-${id}`, processId: `chat-${id}`, startedAt: AT, endedAt: AT, status: 'completed', exitSignal: 'RALPH_NEXT', headSha: `sha${n}`, ...over,
});
const record = (id: string, over: Loose = {}): Loose => ({
    sessionId: id, workspaceId: REPO, originalGoal: `Make it work é 😀 for ${id}\nand more`, maxIterations: 5, currentIteration: 2, phase: 'complete', startedAt: AT,
    iterations: [iteration(1, id, { processId: `gone-${id}` }), iteration(2, id)], loops: [{ loopIndex: 1, goal: 'g', startIteration: 1, startedAt: AT }], ...over,
});
const ended = (terminalReason: string, over: Loose = {}) => ({ terminalReason, completedAt: AT, ...over });
const asking = (id: string, over: Loose = {}): Loose => ({
    phase: 'awaiting-input', humanInputs: [{ iteration: 1, answeredAt: AT, answers: [{ question: 'Old?', answer: 'Yes' }] }],
    pendingInput: { iteration: 2, processId: `chat-${id}`, requestedAt: AT, request: { context: 'Some context', questions: [{ question: 'Which color?', options: ['red', 'blue'] }, { question: 'Which parts?', multiSelect: true }] } }, ...over,
});

describe.skipIf(why !== undefined)(`Rust front Ralph runs${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    let journal: RalphSessionStore;
    let root: string;
    const watching = new AbortController();
    /** The sessions the pages were told of. */
    const told = new Set<string>();

    /** `?node` makes coc-server leave a request to Node. */
    async function call(method: string, request: object, node = false): Promise<string> {
        const answer = await fetch(`${front.url}/rpc/coc.v1.AutomationService/${method}${node ? '?node' : ''}`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request),
        });
        return `${answer.status} ${await answer.text()}`;
    }

    /** What both answer. */
    async function same(method: string, request: object): Promise<string> {
        const ours = await call(method, request);
        expect(ours).toBe(await call(method, request, true));
        return ours;
    }

    const idOf = (session: string, repo = REPO) => encodeAutomationId(repo, `ralph:${session}`);

    async function addSession(id: string, over: Loose, metadata: Loose = {}): Promise<void> {
        await journal.updateSessionRecord(REPO, id, () => record(id, over) as unknown as RalphSessionRecord);
        await journal.appendProgressSection(REPO, id, { iteration: 1, signal: 'RALPH_NEXT', timestamp: AT, body: 'Did the first part.' });
        await journal.appendProgressSection(REPO, id, { iteration: 2, signal: 'NONE', timestamp: AT, body: 'And the second.\n- é 😀' });
        await store.addProcess({
            id: `chat-${id}`, type: 'chat', promptPreview: id, fullPrompt: id, status: 'completed', startTime: new Date(AT), endTime: new Date(AT), workingDirectory: path.join(root, REPO),
            metadata: { type: 'chat', workspaceId: REPO, mode: 'ralph', provider: 'claude', model: 'opus', reasoningEffort: 'high', ralph: { sessionId: id, phase: 'awaiting-input', originalGoal: 'g' }, ...metadata },
        } as unknown as AIProcess);
    }

    const tasks = (session: string) => {
        const db = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
        try {
            return db.prepare('SELECT * FROM queue_tasks WHERE instr(payload, ?) ORDER BY rowid').all(session) as Loose[];
        } finally {
            db.close();
        }
    };

    /** Node keeps the place of a field that was left out and is filled in later. */
    const inOrder = ({ workingDirectory, ...payload }: Loose) => ({ ...payload, workingDirectory });
    const saved = (session: string) => fs.readFileSync(path.join(front.dataDir, 'repos', REPO, 'ralph-sessions', session, 'session.json'), 'utf8');

    /** Everything a session left behind. */
    async function left(session: string): Promise<unknown> {
        const files = path.join(front.dataDir, 'repos', REPO, 'ralph-sessions', session);
        return {
            files: Object.fromEntries(fs.readdirSync(files).map(name => [name, fs.readFileSync(path.join(files, name), 'utf8')])),
            tasks: tasks(session).map(({ payload, config, ...task }) => ({ ...Object.fromEntries(Object.entries(task).sort()), payload: inOrder(JSON.parse(payload)), config: JSON.parse(config) })),
            chat: (await store.getProcess(`chat-${session}`))?.metadata,
        };
    }

    /** Without what differs between the two of a pair: the session, other ids and times. */
    const alike = (session: string, value: unknown) => {
        const text = (typeof value === 'string' ? value : JSON.stringify(value, null, 1)).replaceAll(idOf(session), 'AUTOMATION').replaceAll(session, 'SESSION');
        return text.replaceAll(/20\d\d-\d\d-\d\dT[\d:.]+Z/g, at => at === AT ? 'then' : 'now').replaceAll(/\b1[789]\d{11}(-\w+)?\b/g, 'made').replaceAll(/"queue_position": \d+/g, 'place');
    };

    /** Do the same on both sessions of a new pair; answers what coc-server did. */
    async function act(action: Loose, over: Loose | ((id: string) => Loose), metadata: Loose = {}, name = 's'): Promise<Loose> {
        const pair = `${name}-${Math.random().toString(36).slice(2, 10)}`;
        const ids = SIDES.map(side => `${pair}-${side}`);
        for (const id of ids) {await addSession(id, typeof over === 'function' ? over(id) : over, metadata);}
        return again(ids, action);
    }

    async function again(ids: string[], action: Loose): Promise<Loose> {
        const seen: string[][] = [];
        for (const [index, id] of ids.entries()) {
            const before = saved(id);
            const answer = await call('RunAutomation', { id: idOf(id), ...action }, index === 1);
            if (saved(id) !== before) {await vi.waitFor(() => expect(told).toContain(id), 10_000);}
            seen.push([alike(id, answer), alike(id, await left(id))]);
        }
        for (const part of [0, 1]) {expect(seen[0][part]).toBe(seen[1][part]);}
        const answer = seen[0][0];
        return { ids, status: Number(answer.slice(0, 3)), body: JSON.parse(answer.slice(4)), left: seen[0][1] };
    }

    beforeAll(async () => {
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-ralph-runs-')));
        front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_QUEUE: 'server', COC_STORE_OWNER_SCHEDULES: 'server', COC_SERVICE_OWNER_AUTOMATION_SERVICE: 'server',
        });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        journal = new RalphSessionStore({ dataDir: front.dataDir });
        const post = async (method: string, request: object) => {
            const answer = await fetch(`${front.url}/rpc/coc.v1.${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
            expect(answer.status, await answer.text()).toBe(200);
        };
        // Paused, so that no task starts.
        for (const id of [REPO, TREE]) {
            fs.mkdirSync(path.join(root, id));
            await post('ProjectService/CreateRepo', { id, rootPath: path.join(root, id), name: id });
            await post('ChatService/UpdateQueue', { repoId: id, controls: { paused: true }, updateMask: 'paused' });
        }
        const changes = createClient(EventService, createConnectTransport({ httpVersion: '1.1', baseUrl: `${front.url}/rpc` }))
            .watch(create(WatchRequestSchema, { subscriptions: [{ id: 'r', target: { case: 'changes', value: { topics: ['ralph'] } } }] }), { signal: watching.signal });
        await new Promise<void>((resolve, reject) => {
            void (async () => {
                for await (const { event } of changes) {
                    if (event.case === 'synced') {resolve();}
                    if (event.case === 'changed') {event.value.ids.forEach(id => told.add(id));}
                }
            })().catch(error => watching.signal.aborted || reject(error as Error));
        });
    }, 180_000);
    afterAll(async () => {
        watching.abort();
        store?.close();
        await front?.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('lists and reads sessions', async () => {
        const list = (request: object) => same('ListAutomations', { ralph: true, ...request });
        expect(await list({ repoId: REPO })).toBe('200 {}');
        await addSession('read-done', ended('CAP_REACHED', { worktree: { id: 'w', path: '/tmp/w', status: 'active' }, submits: [{ submitIndex: 1, status: 'completed' }], unknown: { b: 1, a: null } }));
        await addSession('read-long', { originalGoal: `  ${'é😀x'.repeat(40)}\nmore`, phase: 'executing' }, { provider: undefined, model: undefined, reasoningEffort: 'extreme' });
        await addSession('read-asks', asking('read-asks'), { workspaceId: OTHER });
        fs.mkdirSync(path.join(front.dataDir, 'repos', REPO, 'ralph-sessions', 'empty'));
        expect(await list({ repoId: REPO })).toContain('read-long');
        const waiting = await list({ repoId: REPO, awaitingInputOnly: true });
        expect(waiting).toContain('read-asks');
        expect(waiting).not.toContain('read-done');
        await list({ repoIds: [REPO, 'none', REPO] });
        await list({ repoIds: [REPO, ''] });
        await list({});
        for (const session of ['read-done', 'read-long', 'read-asks', 'empty', 'none']) {await same('GetAutomation', { id: idOf(session) });}
        expect(await same('GetAutomation', { id: idOf('read-done') })).toMatch(/"resumeDefaults":\{"provider":"claude","model":"opus","reasoningEffort":"high"\}/);
    }, 60_000);

    it('refuses what a session does not take', async () => {
        const id = idOf('read-done');
        await same('UpdateAutomation', { automation: { id, name: 'x' }, updateMask: 'name' });
        await same('DeleteAutomation', { id });
        expect(await same('ListAutomationRuns', { id })).toBe('200 {}');
        await same('RunAutomation', { id });
        await same('RunAutomation', { id: encodeAutomationId(REPO, 'sch_1'), ralphStop: {} });
        await same('RunAutomation', { id: idOf('none'), ralphStop: {} });
        await same('RunAutomation', { id: idOf('none'), ralphSetMaxIterations: {} });
        await same('GetAutomation', { id: idOf('../../x') });
    }, 60_000);

    it('continues a session that stopped short', async () => {
        const done = await act({ ralphContinue: { additionalIterations: 3 } }, ended('CAP_REACHED'));
        expect(done).toMatchObject({ status: 200, body: { ralph: { nextIteration: 3, maxIterations: 8, session: { phase: 'executing' } } } });
        expect(done.left).toContain('Loop continued at');
        expect(done.left).toContain('"provider": "claude"');
        // Its task waits in the queue now.
        expect((await again(done.ids, { ralphResume: {} })).body.message).toBe('A Ralph task for this session is still queued');
        expect((await same('GetAutomation', { id: idOf(done.ids[0]) }))).toContain('"running":true');
        const own = await act({ ralphContinue: { ai: { provider: 'codex', model: ' gpt ', reasoningEffort: 'low' } } }, ended('NO_SIGNAL', { loops: undefined }));
        expect(own).toMatchObject({ status: 200, body: { ralph: { maxIterations: 25 } } });
        await act({ ralphContinue: { ai: { effortTier: 'high' } } }, ended('CAP_REACHED'), { autoProviderRouting: { requested: true }, afterEffortTier: 'low' });
        await act({ ralphContinue: { ai: {} } }, ended('CAP_REACHED', { iterations: [] }), { autoProviderRouting: { requested: true }, afterEffortTier: 'low' });
        await act({ ralphContinue: {} }, ended('CAP_REACHED', { worktree: { path: path.join(root, TREE), status: 'active' } }), { workspaceId: OTHER });
        await act({ ralphContinue: {} }, ended('CAP_REACHED'), { autoProviderRouting: { requested: true }, afterEffortTier: 'low' });
    }, 90_000);

    it.each([
        ['a finished goal', {}, ended('RALPH_COMPLETE')], ['one to check by hand', {}, ended('MANUAL_VERIFICATION_ONLY')], ['a cancelled one', {}, ended('CANCELLED')],
        ['a stopped one', {}, ended('USER_STOPPED')], ['a running one', {}, { phase: 'executing' }], ['too much', { additionalIterations: 201 }, ended('CAP_REACHED')],
        ['more than any may have', { additionalIterations: 10 }, ended('CAP_REACHED', { maxIterations: 495 })], ['an unknown provider', { ai: { provider: 'x' } }, ended('CAP_REACHED')],
        ['an unknown effort', { ai: { reasoningEffort: 'max' } }, ended('CAP_REACHED')], ['an unknown tier', { ai: { effortTier: 'max' } }, ended('CAP_REACHED')],
    ])('does not continue %s', async (_name, ralphContinue, over) => {
        expect((await act({ ralphContinue }, over)).status).not.toBe(200);
    }, 60_000);

    it('starts a new loop', async () => {
        fs.writeFileSync(path.join(front.dataDir, 'repos', REPO, 'preferences.json'), JSON.stringify({ maxRalphIterations: 7 }));
        const done = await act({ ralphNewLoop: { newGoal: ' Now the docs ' } }, ended('RALPH_COMPLETE'));
        expect(done).toMatchObject({ status: 200, body: { ralph: { loopIndex: 2, maxIterations: 12 } } });
        await act({ ralphNewLoop: { newGoal: 'Docs', additionalIterations: 2 } }, ended('RALPH_COMPLETE', { loops: undefined }));
        for (const [ralphNewLoop, over] of [
            [{ newGoal: ' ' }, ended('RALPH_COMPLETE')], [{ newGoal: 'x' }, ended('CAP_REACHED')], [{ newGoal: 'x' }, ended('MANUAL_VERIFICATION_ONLY')],
            [{ newGoal: 'x' }, { phase: 'executing' }], [{ newGoal: 'x', additionalIterations: 999 }, ended('RALPH_COMPLETE')], [{ newGoal: 'x' }, ended('RALPH_COMPLETE', { maxIterations: 499 })],
        ] as const) {expect((await act({ ralphNewLoop }, over)).status).not.toBe(200);}
    }, 90_000);

    it('resumes a stuck session', async () => {
        const stuck = { phase: 'executing', humanInputs: [{ iteration: 2, answeredAt: AT, answers: [{ question: 'Old?', answer: ['Yes', 'No'] }], note: 'n' }] };
        expect((await act({ ralphResume: {} }, stuck)).left).toContain('Session resumed at');
        expect((await act({ ralphResume: { ai: { provider: 'copilot' } } }, { ...stuck, completion: { reason: 'iteration-failed', at: AT } })).left).not.toContain('iteration-failed');
        for (const over of [{ phase: 'executing', maxIterations: 2 }, ended('CAP_REACHED')]) {expect((await act({ ralphResume: {} }, over)).status).not.toBe(200);}
    }, 60_000);

    it('takes an answer, once', async () => {
        const answers = [{ values: ['red é'] }, { values: ['a', 'b'], multi: true }];
        const done = await act({ ralphInput: { answers, note: ' As soon as you can ' } }, asking);
        expect(done.status).toBe(200);
        expect(done.left).toContain('Which color?');
        expect(done.left).not.toContain('awaiting-input');
        expect((await again(done.ids, { ralphInput: { answers } })).body.message).toContain('input is only accepted while awaiting input');
        // At the limit there is room for the answer.
        await act({ ralphInput: { answers, ai: { model: 'sonnet' } } }, id => asking(id, { maxIterations: 2 }));
        for (const ralphInput of [{}, { answers: [{}] }, { answers, note: 'x'.repeat(10_001) }, { answers: [{ values: ['x'.repeat(10_001)] }, {}] }]) {
            expect((await act({ ralphInput }, asking)).status).not.toBe(200);
        }
    }, 60_000);

    it('lets only one of two answers in at the same time', async () => {
        await addSession('race', asking('race'));
        const request = { id: idOf('race'), ralphInput: { answers: [{ values: ['red'] }, { values: ['a'], multi: true }] } };
        const statuses = (await Promise.all([call('RunAutomation', request), call('RunAutomation', request)])).map(answer => answer.slice(0, 3));
        expect(statuses.sort()).toEqual(['200', '400']);
        expect(tasks('race')).toHaveLength(1);
    }, 60_000);

    it('stops a session that waits', async () => {
        const done = await act({ ralphStop: {} }, asking);
        expect(done.status).toBe(200);
        expect(done.left).toContain('USER_STOPPED');
        expect((await again(done.ids, { ralphStop: {} })).status).not.toBe(200);
        expect((await act({ ralphStop: {} }, { phase: 'executing' })).status).not.toBe(200);
    }, 60_000);

    it('opens a pull request for a finished session', async () => {
        const submits = [{ submitIndex: 1, status: 'completed', commitShas: ['a', 'b'] }];
        const done = await act({ ralphSubmitPr: {} }, ended('USER_STOPPED', { submits, baselineSha: 'base' }));
        expect(done).toMatchObject({ status: 200, body: { ralph: { submitIndex: 2 } } });
        expect((await again(done.ids, { ralphSubmitPr: {} })).body.message).toBe('A Ralph task for this session is still queued');
        for (const over of [{ phase: 'executing' }, ended('RALPH_COMPLETE', { submits: [{ submitIndex: 1, status: 'running' }] })]) {
            expect((await act({ ralphSubmitPr: {} }, over)).status).not.toBe(200);
        }
    }, 60_000);

    it('changes the limit', async () => {
        const set = (maxIterations: number) => ({ ralphSetMaxIterations: { maxIterations } });
        expect(await act(set(1), { phase: 'executing' })).toMatchObject({ status: 200, body: { ralph: { maxIterations: 1 } } });
        await act(set(500), asking);
        for (const [most, over] of [[0, {}], [501, { phase: 'executing' }], [9, ended('CAP_REACHED')]] as const) {expect((await act(set(most), over)).status).not.toBe(200);}
    }, 60_000);
});
