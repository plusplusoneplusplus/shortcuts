/**
 * What the dashboard reads must be the same whoever reads it: a chat's whole
 * record (`GetChat` with the full and record views, its children, one
 * workspace's chat), and `ListChats` of one repo, its pinned chats and the
 * index of every workspace. coc-server's and Node's answers must match byte
 * for byte. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GLOBAL_WORKSPACE_ID, createRepoGroup, mutateRepoGroup } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { CHATS, addChat, at, ended, iso, mixed, numbers, reply, type Loose } from './front-chats';
import { sameAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

const REPO = 'ws-repo';
const usage = (over: Loose = {}) => ({ inputTokens: 1000, outputTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 40, totalTokens: 1200, turnCount: 1, ...over });
const bot = (over: Loose = {}) => ({ state: 'active', source: 'teams', controllerKey: 'teams-bridge', controllerLabel: 'Teams bridge', ...over });

/** What only a whole record or a repo's row shows. */
const RECORDS: Record<string, Loose> = {
    ...CHATS,
    everything: {
        ...ended, result: 'The result', fullPrompt: 'The whole prompt', structuredResult: '{"b":1}', resultFilePath: 'r.txt', rawStdoutFilePath: 'o.txt', dataFilePath: 'd.json',
        groupMetadata: { type: 'g', 2: 'two', 1: 'one' }, backend: 'copilot', workingDirectory: '/work', sdkSessionId: 'sdk', stale: true,
        activeProviderSession: { provider: 'claude', sessionId: 's', segmentId: 'seg', firstTurnIndex: 2, boundAt: iso(7) },
        tokenLimit: 1000, currentTokens: 500, systemTokens: 10, toolDefinitionsTokens: 20, conversationTokens: 30,
        metadata: { sessionCategory: 'review', planFilePath: 'plan.md', workItemId: 'w1', mode: 'plan', liveStatus: 'Thinking' },
    },
    cards: { ...ended, decisions: [
        { id: 'dec_1', question: 'Which?', options: [{ label: 'A', consequence: 'c' }, { label: 'B', consequence: 'd' }], recommended: 1, reason: 'r', state: 'answered', chosen: 0, answeredBy: 'user', createdAt: iso(5), settledAt: iso(6) },
        { id: 'dec_2', question: 'And?', options: [], recommended: 0, state: 'open', createdAt: iso(7) },
    ] },
    priced: { ...ended, cumulativeTokenUsage: usage({ actualUsdCost: 0.5, costBreakdown: { inputUsd: 0.1, cachedInputUsd: 0, cacheWriteUsd: 0, outputUsd: 0.4 } }), metadata: { model: 'claude-sonnet-4.5' }, conversationTurns: [
        reply({ tokenUsage: usage() }), { role: 'user', content: 'More', timeline: [], model: 'gpt-5' }, reply({ tokenUsage: usage({ actualUsdCost: 0.25 }) }),
        { role: 'user', content: 'Odd', timeline: [], model: 'no-such-model' }, reply({ tokenUsage: usage() }), reply({}),
    ] },
    unpriced: { ...ended, cumulativeTokenUsage: usage(), conversationTurns: [reply({ tokenUsage: usage() })] },
    noUsage: { ...ended, cumulativeTokenUsage: usage(), conversationTurns: [reply({})] },
    noModel: { ...ended, status: 'failed', error: 'CLI: Model "gone-1" is not available. Pick another.', metadata: { provider: 'copilot' } },
    closed: { ...ended, status: 'failed', error: 'Error: Working directory /data/sandboxes/sb12ab/repo does not exist or is not a directory' },
    ralph: { ...ended, type: 'chat', metadata: { mode: 'ralph', ralph: { sessionId: 'ralph-1', phase: 'executing', currentIteration: 3, originalGoal: 'Goal' }, taskGroup: { groupId: 'g', groupType: 'ralph', role: 'iteration', itemKey: '3', workspaceId: REPO } } },
    answered: { ...ended, metadata: { askUserAnswers: [
        { questionId: 'old', batchId: 'b0', answer: 'kept without its question' },
        { questionId: 'q1', batchId: 'b1', answer: ['a', 'typed'], card: { question: 'Which?', type: 'multi-select', options: [{ value: 'a', label: 'A', description: 'The first' }, { value: 'b', label: 'B' }] } },
        { questionId: 'q2', batchId: 'b1', answer: null, skipped: true, card: { question: 'Why?', type: 'text' } },
        { questionId: 'q3', answer: 'yes', card: { question: 'Go?', type: 'confirm' } },
    ] } },
    oddGroup: { ...ended, metadata: { ralph: { sessionId: 'ralph-2' }, taskGroup: { groupId: ' ', groupType: 'x', role: 'r', workspaceId: 'w' } } },
    otherType: { ...ended, type: 'workflow', pinnedAt: iso(6), metadata: { mode: 'ask' } },
    pinnedRalph: { ...ended, pinnedAt: iso(7), metadata: { mode: 'autopilot', ralph: { sessionId: 'ralph-3', phase: 'complete' }, sessionCategory: 'code' } },
    pinnedAsk: { ...ended, pinnedAt: iso(8), archived: true, metadata: { mode: 'ask', botControl: bot({ externalThreadUrl: 'https://example.com/x' }) } },
    byBot: { ...ended, pinnedAt: iso(5), metadata: { botControl: bot() } },
    byOddBot: { ...ended, pinnedAt: iso(5), metadata: { botControl: bot({ extra: 1 }) } },
    noTurns: { ...ended, conversationTurns: undefined, result: 'Short', fullPrompt: 'Only this' },
};
const VIEWS = [
    { view: 'CHAT_VIEW_FULL' }, { view: 'CHAT_VIEW_FULL', turnsLimit: 2 }, { view: 'CHAT_VIEW_FULL', turnsLimit: 900 }, { view: 'CHAT_VIEW_RECORD' }, { includeChildren: true },
];

interface ChatList { chats?: (Loose & { id: string; detail?: Loose })[]; nextPageToken?: string; total?: number }

describe.skipIf(why !== undefined)(`Rust front chat records${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    let project: string;

    const list = (request: object, byFront = true) => sameAnswer<ChatList>(front.url, 'listChats', request, byFront);
    const get = (request: object, byFront = true) => sameAnswer<{ chat?: Loose & { detail?: Loose }; children?: Loose[] }>(front.url, 'getChat', request, byFront);

    /** Every way the dashboard and its filters list a repo and the index. */
    async function sameLists(): Promise<void> {
        for (const repoId of [REPO, project, 'ws-none']) {
            for (const over of [
                {}, { includeDetail: true, includeArchived: true }, { includeDetail: true, includeArchived: true, unseenOnly: true, pageSize: 9 }, { unseenOnly: true, pageToken: '5' },
                { statusIn: ['completed', 'failed', 'cancelled'], pageSize: 7, pageToken: '3', includeDetail: true }, { statusIn: ['odd'] }, { kinds: ['CHAT_KIND_THREAD'] }, { states: ['CHAT_STATE_WORKING'] },
                { pinnedOnly: true }, { pinnedOnly: true, includeDetail: true, includeArchived: true }, { pageSize: 1000 }, { pageToken: '9999' },
            ]) {await list({ repoId, ...over });}
        }
        for (const over of [
            {}, { pageSize: 11, offset: 5 }, { pageSize: 500 }, { statusIn: ['running', 'odd'] }, { statusIn: ['odd'] }, { type: 'workflow' }, { archived: true }, { archived: false, pageSize: 5 },
            { workspaceId: project, pageSize: 500 }, { since: iso(0), until: iso(0) }, { since: iso(1) }, { offset: 9999 }, { offset: -3 },
        ]) {await list({ allWorkspaces: true, ...over });}
    }

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server', COC_SERVICE_OWNER_CHAT_SERVICE: 'server' });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        project = (await createRepoGroup(front.dataDir, store, { name: 'Marked', members: [] })).id;
        for (const [id, chat] of Object.entries(RECORDS)) {
            await addChat(store, id, REPO, chat);
            await addChat(store, `p-${id}`, project, { ...chat, parentProcessId: 'main' });
        }
        await addChat(store, 'main', project, { ...ended, title: 'Not shown', pinnedAt: iso(1) });
        await addChat(store, 'global', GLOBAL_WORKSPACE_ID, ended);
        await store.addProcess({ id: 'empty', type: 'chat', promptPreview: 'Prompt', fullPrompt: 'The prompt', result: 'The result', status: 'completed', startTime: at(0), metadata: { type: 'chat', workspaceId: REPO } } as never);
        await mutateRepoGroup(front.dataDir, project, file => ({ ...file, orchestratorProcessId: 'main', adoptedAt: iso(40), threadMarks: { 'p-finished': { resolved: true, at: iso(55) } } }));
        store.markSeen('finished', iso(50));
        store.markSeen('failed', iso(49));
        store.markSeen('p-finished', iso(50));
    }, 180_000);
    afterAll(async () => {
        store?.close();
        await front?.close();
    });

    it.each(Object.keys(RECORDS))('reads the same record: %s', async id => {
        for (const view of VIEWS) {
            await get({ id, ...view });
            await get({ id: `p-${id}`, workspaceId: project, ...view });
        }
    });

    it('fills what a record holds', async () => {
        const { chat } = await get({ id: 'everything', view: 'CHAT_VIEW_FULL' });
        expect(chat?.detail).toMatchObject({ fullPrompt: 'The whole prompt', result: 'The result', activeProviderSession: { segmentId: 'seg' }, extra: { resultFilePath: 'r.txt' } });
        expect((await get({ id: 'priced', view: 'CHAT_VIEW_FULL' })).chat?.detail?.extra).toMatchObject({ conversationCostEstimate: { displayedUsdCostSource: 'mixed', unpricedTurnCount: 2 } });
        expect((await get({ id: 'noModel', view: 'CHAT_VIEW_RECORD' })).chat?.detail?.extra).toMatchObject({ unavailableModel: 'gone-1' });
        // A chat without turns still shows its prompt and result.
        expect((await get({ id: 'empty', view: 'CHAT_VIEW_FULL', turnsLimit: 3 })).chat?.detail).toMatchObject({ fullPrompt: 'The prompt', result: 'The result' });
    });

    it('reads a chat with its children', async () => {
        for (const view of VIEWS) {
            const { children } = await get({ id: 'main', ...view, includeChildren: true });
            expect(children).toHaveLength(Object.keys(RECORDS).length);
        }
        await get({ id: 'main', view: 'CHAT_VIEW_RECORD', includeChildren: true, workspaceId: project });
    }, 60_000);

    it('finds a chat by its queue id, and only in its workspace', async () => {
        for (const view of VIEWS) {
            expect((await get({ id: 'queue_finished', ...view })).chat).toMatchObject({ id: 'finished' });
            await get({ id: 'finished', workspaceId: 'elsewhere', ...view });
            await get({ id: 'none', ...view });
        }
        await get({ id: 'finished', workspaceId: REPO });
        for (const id of Object.keys(RECORDS)) {await get({ id, workspaceId: REPO, jobPreview: true });}
        await get({ id: 'finished', jobPreview: true });
        await addChat(store, 'interview', 'ws-other', { ...ended, metadata: { ralph: { sessionId: 'ralph-9', phase: 'grilling' } } });
        for (const view of VIEWS) {await get({ id: 'interview', ...view });}
    });

    it('lists the same chats of a repo and of the index', async () => {
        await sameLists();
        const { chats } = await list({ repoId: REPO, includeDetail: true, includeArchived: true, pageSize: 200 });
        expect(chats).toHaveLength(Object.keys(RECORDS).length + 1);
        const { chats: pinned } = await list({ repoId: REPO, pinnedOnly: true, includeDetail: true });
        expect(pinned?.find(chat => chat.id === 'pinnedRalph')?.detail).toMatchObject({ executionMode: 'ralph' });
    }, 120_000);

    it('shows the same bot control once it is switched on', async () => {
        const shown = async () => (await get({ id: 'byBot', view: 'CHAT_VIEW_RECORD' })).chat?.detail?.botControl;
        expect(await shown()).toBeUndefined();
        const res = await fetch(`${front.url}/rpc/coc.v1.SettingService/UpdateSettings`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, values: { 'features.botManagedConversations': true } }),
        });
        expect(res.status, await res.text()).toBe(200);
        expect(await shown()).toEqual({ state: 'active', source: 'teams', controllerLabel: 'Teams bridge' });
        for (const id of ['byOddBot', 'pinnedAsk', 'settings']) {
            for (const view of VIEWS) {await get({ id, ...view });}
        }
        await sameLists();
    }, 120_000);

    it('reads the same when chats are put together at random', async () => {
        const next = numbers(11);
        const values = Object.values(RECORDS);
        for (let chat = 0; chat < 300; chat++) {
            const id = await addChat(store, `random-${chat}`, next(3) ? REPO : project, { ...mixed(next, values), parentProcessId: next(2) ? 'global' : undefined });
            if (next(2)) {store.markSeen(id, iso(next(2) ? 50 : 49));}
        }
        await sameLists();
        for (let chat = 0; chat < 60; chat++) {await get({ id: `random-${chat}`, ...VIEWS[chat % VIEWS.length] });}
        await get({ id: 'global', view: 'CHAT_VIEW_RECORD', includeChildren: true });
    }, 180_000);
});
