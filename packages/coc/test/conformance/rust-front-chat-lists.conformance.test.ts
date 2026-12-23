/**
 * One chat (`GetChat`) and the project and global lists (`ListChats`) must be
 * the same whoever reads them: coc-server's and Node's answers must match byte
 * for byte. The chats are written to the database the servers share: one for
 * each thing a chat can carry, then many put together at random.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GLOBAL_WORKSPACE_ID, createRepoGroup, mutateRepoGroup } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore, type AIProcess, type ConversationTurn } from '@plusplusoneplusplus/forge';
import { sameAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

type Loose = Record<string, unknown>;
interface ChatList { chats?: (Loose & { id: string; state?: string })[]; nextPageToken?: string }

const T0 = Date.UTC(2026, 0, 2, 3, 4, 5, 67);
const at = (seconds: number) => new Date(T0 + seconds * 1000);
const iso = (seconds: number) => at(seconds).toISOString();

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const question = (questionId: string, over: Loose = {}) => ({ questionId, turnIndex: 0, question: `${questionId}?`, type: 'select', options: [{ value: 'a', label: 'A' }], ...over });
const call = (name: string, args: Loose, over: Loose = {}) => ({
    type: 'tool-complete', timestamp: at(3), toolCall: { id: `${name}-1`, name, status: 'completed', startTime: at(2), endTime: at(3), args, result: 'ok', ...over },
});
const reply = (over: Loose) => ({ role: 'assistant', content: 'Done.', timeline: [], ...over });
const ended = { status: 'completed', endTime: at(50), lastEventAt: at(50) };

/** One chat for each thing a chat can carry. */
const CHATS: Record<string, Loose> = {
    bare: {},
    finished: { ...ended, title: 'Generated', lastMessagePreview: '<chat-style>\nshort\n</chat-style>\n\nWhat is new', parentProcessId: 'bare' },
    failed: { ...ended, status: 'failed', customTitle: ' Mine ', error: 'Working directory /tmp/x does not exist or is not a directory' },
    cancelled: { ...ended, status: 'cancelled', archived: true, pinnedAt: iso(3) },
    running: { status: 'running', pinnedAt: iso(9), lastEventAt: at(70), metadata: { mode: 'autopilot', liveStatus: ' Reading ' } },
    queued: { status: 'queued', promptPreview: '<attached_file name="only.txt" type="text/plain">\nhi\n</attached_file>' },
    untitled: { promptPreview: '   ' },
    long: { ...ended, lastMessagePreview: 'wörld '.repeat(60), pinnedAt: iso(4) },
    settings: { ...ended, metadata: {
        mode: 'ask', provider: 'claude', model: 'm-1', reasoningEffort: 'high', zeta: { b: 1, a: [true, null, 'x', 1.5] }, 10: 'ten', 2: 'two', botControl: { state: 'x' },
        notePath: 'plans/a.md', noteTitle: 'A', autoCompact: { enabled: true, thresholdTokens: 120000, paused: { reason: 'failed' }, lastResult: { outcome: 'compacted', at: iso(20) } },
        compaction: { state: 'completed', taskId: 't', priorStatus: 'completed', startedAt: iso(10), completedAt: iso(12), messagesRemoved: 12, tokensRemoved: 3400.5, summary: 'S' },
    } },
    oddSettings: { ...ended, metadata: { mode: 'other', autoCompact: { enabled: true, thresholdTokens: 1.5 }, notePath: '', noteTitle: 'No path', restartResume: { wakeupId: 'w', firesAt: iso(5), attempt: 1, fired: true }, usageLimitRetry: { firesAt: iso(5) } } },
    usageLimit: { ...ended, status: 'failed', error: 'You hit your limit', metadata: { usageLimitRetry: { wakeupId: 'w', firesAt: iso(500), resetsAt: iso(480), attempt: 2 } } },
    restarted: { ...ended, status: 'failed', metadata: { restartResume: { wakeupId: 'w', firesAt: iso(600), attempt: 1 } } },
    context: { ...ended, cumulativeTokenUsage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 3, tokenLimit: 200000, currentTokens: 71000 } },
    overfull: { ...ended, cumulativeTokenUsage: { totalTokens: 3, tokenLimit: 100, currentTokens: 900 } },
    asking: { status: 'running', pendingAskUser: [question('q1', { batchId: 'b1', recommended: 0 }), question('q2', { batchId: 'b2' }), question('q3', { batchId: 'b1', type: 'yes-no' })] },
    posted: { ...ended, pendingAskUser: [question('q4', { detached: true, batchId: 'b3', type: 'text' })] },
    leftover: { ...ended, pendingAskUser: [question('q5')] },
    deciding: { ...ended, decisions: [{ id: 'dec_1', question: 'Which?', options: [{ label: 'A', consequence: 'c' }], recommended: 0, state: 'open', createdAt: iso(5) }] },
    waiting: { status: 'running', pendingMessages: [
        { id: 'm1', content: '<chat-style>\nshort\n</chat-style>\n\nNext', createdAt: iso(30), mode: 'ask', images: [PNG, 'not an image'], fileAttachmentMeta: [{ name: 'i.png', mimeType: 'image/png', size: 5, category: 'image' }, { name: 'a.txt', mimeType: 'text/plain', size: 12.4, category: 'text' }] },
        { id: 'm2', content: 'And then', createdAt: iso(31) },
    ] },
    resolved: { ...ended, metadata: { threadResolution: { resolved: true, at: iso(60) } } },
    reopened: { ...ended, metadata: { threadResolution: { resolved: false, at: iso(60) } } },
    movedOn: { ...ended, lastEventAt: at(90), metadata: { threadResolution: { resolved: true, at: iso(60) } } },
    checklist: { ...ended, conversationTurns: [
        reply({ timeline: [call('mcp__coc_llm_tools__update_checklist', { title: 'Plan', steps: [{ text: 'one', status: 'done' }, { text: 'two', status: 'in_progress' }, { text: 'three', status: 'pending' }] }), call('Read', { path: 'x' })] }),
    ] },
    tasks: { ...ended, conversationTurns: [
        reply({ model: 'late-model', provider: 'codex', timeline: [call('TaskCreate', { subject: 'First' }, { id: 'a', result: 'Task #1 created' }), call('TaskCreate', { subject: 'Second' }, { id: 'b', result: 'Task #2 created' }), call('TaskUpdate', { taskId: '1', status: 'completed' }, { id: 'c' })] }),
        reply({ content: 'Then', model: 'later-model' }),
    ] },
    storedCalls: { ...ended, conversationTurns: [reply({ toolCalls: [call('TodoWrite', { todos: [{ content: 'a', status: 'completed', activeForm: 'A' }, { content: 'b', status: 'in_progress', activeForm: 'B' }] }).toolCall] })] },
};

describe.skipIf(why !== undefined)(`Rust front chat lists${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    /** A project with resolve marks and a project chat, and one with neither. */
    let project: string;
    let plain: string;

    async function add(id: string, workspaceId: string, { metadata, conversationTurns = [], ...fields }: Loose): Promise<string> {
        await store.addProcess({
            id, type: 'chat', promptPreview: `Prompt of ${id}`, fullPrompt: id, status: 'completed', startTime: at(0), ...fields,
            metadata: { type: 'chat', workspaceId, ...metadata as object },
            conversationTurns: [{ role: 'user', content: 'Hi', timeline: [] }, ...conversationTurns as Loose[]].map((turn, turnIndex) => ({ turnIndex, timestamp: at(turnIndex), ...turn })) as unknown as ConversationTurn[],
        } as unknown as AIProcess);
        return id;
    }

    const list = (request: object, byFront = true) => sameAnswer<ChatList>(front.url, 'listChats', request, byFront);
    const get = (request: object, byFront = true) => sameAnswer<{ chat?: Loose }>(front.url, 'getChat', request, byFront);

    /** Every filter a client lists with. */
    async function sameEveryWay(scope: object): Promise<ChatList> {
        const all = await list({ ...scope, includeDone: true, includeArchived: true });
        for (const over of [
            {}, { includeDone: true }, { includeArchived: true }, { pinnedOnly: true }, { pinnedOnly: true, includeDone: true, includeArchived: true },
            { includeDetail: true }, { includeDetail: true, includeDone: true, includeArchived: true }, { kinds: ['CHAT_KIND_THREAD'] }, { kinds: ['CHAT_KIND_CHAT', 'CHAT_KIND_PROJECT_CHAT'], includeDone: true },
            { states: ['CHAT_STATE_NEEDS_YOU', 'CHAT_STATE_FAILED'] }, { states: ['CHAT_STATE_DONE'], includeDone: true }, { pageSize: 1000 },
        ]) {await list({ ...scope, ...over });}
        const paged: string[] = [];
        for (let pageToken: string | undefined = ''; pageToken !== undefined;) {
            const page: ChatList = await list({ ...scope, includeDone: true, includeArchived: true, pageSize: 7, pageToken });
            paged.push(...(page.chats ?? []).map(chat => chat.id));
            pageToken = page.nextPageToken || undefined;
        }
        expect(paged).toEqual((all.chats ?? []).map(chat => chat.id));
        return all;
    }

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server', COC_SERVICE_OWNER_CHAT_SERVICE: 'server' });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        project = (await createRepoGroup(front.dataDir, store, { name: 'Marked', members: [] })).id;
        plain = (await createRepoGroup(front.dataDir, store, { name: 'Plain', members: [] })).id;
        for (const [id, chat] of Object.entries(CHATS)) {
            await add(id, GLOBAL_WORKSPACE_ID, chat);
            await add(`p-${id}`, project, chat);
        }
        await add('main', project, { ...ended, title: 'Not shown', pinnedAt: iso(1) });
        await add('in-repo', 'ws-repo', ended);
        await mutateRepoGroup(front.dataDir, project, file => ({
            ...file, orchestratorProcessId: 'main', adoptedAt: iso(40),
            threadMarks: { 'p-finished': { resolved: true, at: iso(55) }, 'p-long': { resolved: false, at: iso(55) }, 'p-context': { resolved: true, at: iso(45) }, 'p-running': { resolved: true, at: iso(99) } },
        }));
    }, 180_000);
    afterAll(async () => {
        store?.close();
        await front?.close();
    });

    it.each(Object.keys(CHATS))('reads the same chat: %s', async id => {
        expect((await get({ id })).chat).toMatchObject({ id });
        expect((await get({ id: `p-${id}` })).chat).toMatchObject({ projectId: project });
    });

    it('reads a chat by its own id, and leaves the rest to Node', async () => {
        await get({ id: 'main' });
        expect((await get({ id: 'in-repo' })).chat).toMatchObject({ repoId: 'ws-repo' });
        for (const request of [
            {}, { id: 'none' }, { id: 'queue_bare' }, { id: 'bare', view: 'CHAT_VIEW_FULL' }, { id: 'bare', view: 'CHAT_VIEW_RECORD' }, { id: 'bare', includeChildren: true },
            { id: 'bare', workspaceId: GLOBAL_WORKSPACE_ID }, { id: 'bare', includeQueueTask: true },
        ]) {await get(request, false);}
    });

    it('lists the same chats outside projects', async () => {
        const { chats } = await sameEveryWay({});
        expect(chats).toHaveLength(Object.keys(CHATS).length);
    }, 60_000);

    it('lists the same chats of a project', async () => {
        const { chats } = await sameEveryWay({ projectId: project });
        const states = new Set(chats?.map(chat => chat.state));
        expect([...states].sort()).toEqual(['CHAT_STATE_DONE', 'CHAT_STATE_FAILED', 'CHAT_STATE_IDLE', 'CHAT_STATE_NEEDS_YOU', 'CHAT_STATE_WORKING']);
        expect(await sameEveryWay({ projectId: plain })).toEqual({});
        await sameEveryWay({ projectId: 'group-none' });
    }, 60_000);

    it('lists the same chats of every project', async () => {
        await sameEveryWay({ allProjects: true });
    }, 60_000);

    it('marks the same chats unread', async () => {
        const unread = async () => (await list({ includeDone: true })).chats?.filter(chat => chat.unread).map(chat => chat.id) ?? [];
        expect(await unread()).toContain('finished');
        store.markSeen('finished', iso(50));
        store.markSeen('failed', iso(49));
        const left = await unread();
        expect(left).toContain('failed');
        expect(left).not.toContain('finished');
        await get({ id: 'finished' });
    });

    it('leaves the lists it cannot build to Node', async () => {
        for (const request of [{ repoId: 'ws-repo' }, { allWorkspaces: true }, { projectId: project, projectFeed: {} }, { pageToken: 'x' }]) {await list(request, false);}
    });

    it('lists the same when chats are put together at random', async () => {
        let seed = 7;
        const next = (n: number) => {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            return Math.floor(seed / 65536) % n;
        };
        const values = Object.values(CHATS);
        const marks: Record<string, { resolved: boolean; at: string }> = {};
        for (let chat = 0; chat < 600; chat++) {
            const parts = Array.from({ length: 1 + next(3) }, () => values[next(values.length)]);
            const id = await add(`random-${chat}`, plain, {
                ...Object.assign({}, ...parts) as Loose, metadata: Object.assign({}, ...parts.map(part => part.metadata ?? {})) as Loose,
                lastEventAt: at(next(100)), archived: next(5) === 0, pinnedAt: next(6) ? undefined : iso(next(20)),
            });
            if (next(2)) {marks[id] = { resolved: next(3) > 0, at: iso(next(100)) };}
        }
        await mutateRepoGroup(front.dataDir, plain, file => ({ ...file, ...(next(2) ? { adoptedAt: iso(30) } : {}), threadMarks: marks }));
        for (const over of [{}, { includeDone: true }, { pinnedOnly: true }, { includeDetail: true, includeDone: true, includeArchived: true }, { pageSize: 40, includeDone: true }]) {
            await list({ projectId: plain, ...over });
        }
        for (let chat = 0; chat < 40; chat++) {await get({ id: `random-${chat}` });}
    }, 120_000);

    it('reads a project whose file is gone', async () => {
        fs.rmSync(path.join(front.dataDir, 'repos', project), { recursive: true, force: true });
        await list({ projectId: project, includeDone: true });
        await get({ id: 'main' });
    });
});
