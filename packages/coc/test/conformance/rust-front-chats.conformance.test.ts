/**
 * A chat's messages (`ChatService/ListMessages`) must be the same whoever
 * reads them: coc-server's and Node's answers must match byte for byte. The
 * chats are written to the database the servers share: one of each kind of
 * turn, then many put together at random from the same pieces.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChatService, ProjectService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore, type AIProcess, type ConversationTurn } from '@plusplusoneplusplus/forge';
import { oneAnswer, sameAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

const T0 = Date.UTC(2026, 0, 2, 3, 4, 5, 67);
const at = (seconds: number) => new Date(T0 + seconds * 1000);
type Loose = Record<string, unknown>;

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const content = (text: string, s: number) => ({ type: 'content', timestamp: at(s), content: text });
const call = (id: string, name: string, over: Loose = {}) => ({ id, name, status: 'completed', startTime: at(3), endTime: at(4), args: {}, ...over });
const tool = (type: string, toolCall: Loose, s: number) => ({ type: `tool-${type}`, timestamp: at(s), toolCall });
/** A finished call: its start row and its end row. */
const ran = (id: string, name: string, args: Loose, result: unknown, over: Loose = {}) => [
    tool('start', call(id, name, { status: 'running', args, endTime: undefined }), 3),
    tool('complete', call(id, name, { args, result: typeof result === 'string' ? result : JSON.stringify(result), ...over }), 4),
];
const steer = (id: string, s: number) => ({ type: 'steering', timestamp: at(s), steeringId: id, contentOffset: 4, timelineIndex: 1, eventOffset: 2 });
const OLD = Array.from({ length: 14 }, (_, i) => `line ${i}`).join('\n');
const PATCH = '*** Begin Patch\n*** Update File: a/b.ts \n@@ here\n one\n\n-two\n+zwei\n*** Add File: new.txt\n+hello\n*** Add File: empty.txt\n*** Delete File: gone.txt\n*** Update File: from.ts\n*** Move to: to.ts\n*** End Patch';
const GIT_DIFF = 'intro\ndiff --git a/x y.txt b/x y.txt\nindex 1..2 100644\n--- a/x y.txt\n+++ b/x y.txt\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/old b/new\nsimilarity index 100%\nrename from old\nrename to new\ndiff --git a/i.png b/i.png\nBinary files a/i.png and b/i.png differ\ndiff --git a/g b/g\ndeleted file mode 100644\ndiff --git a/n b/n\nnew file mode 100644\ndiff --git a/m b/m\nold mode 1\n';
const ACCESS = { kind: 'project-access', projectId: 'group-x', projectName: 'Pro', item: 'github', name: 'o/r', location: 'https://example.com/o/r', branch: 'dev', readOnly: true };

/** Timeline items a reply can be made of. */
const PIECES: Loose[][] = [
    [content('Hello ', 1), content('wörld 😀.\n\nNext', 2)],
    [content('Error: Working directory /data/sandboxes/sb12ab/repo does not exist or is not a directory.', 1)],
    [content('Working directory /tmp/x does not exist or is not a directory', 1)],
    ran('r1', 'Read', { z: 1, file_path: '/a/b.txt', a: { y: [1, null, 'x', 1.5e-9], b: true }, 10: 'ten', 2: 'two' }, 'x'.repeat(5000)),
    ran('b1', 'Bash', { command: `echo ${'long '.repeat(80)}`, description: '' }, 'é'.repeat(300), { error: undefined }),
    [tool('failed', call('f1', 'Bash', { status: 'failed', args: { command: 'false' }, error: 'exit 1', result: 'partial' }), 5)],
    // Tools that take plain text, and arguments of other kinds.
    [tool('start', call('x1', 'apply_patch', { status: 'running', args: PATCH }), 3), tool('complete', call('x1', 'apply_patch', { args: {}, result: 'ok' }), 4)],
    [tool('complete', call('x2', 'apply_patch', { args: PATCH, result: 'ok' }), 4), tool('complete', call('x3', 'odd', { args: '' }), 4), tool('complete', call('x4', 'odd', { args: 5 }), 4), tool('complete', call('x5', 'odd', { args: ['a', 1] }), 4)],
    // Copilot: the finished row has no arguments.
    [tool('start', call('c1', 'view', { status: 'running', args: { path: 'p.ts' }, startTime: at(0) }), 1), tool('complete', call('c1', 'view', { result: 'done' }), 2)],
    [tool('start', call('p1', 'Bash', { status: 'running', args: { command: 'x' }, endTime: undefined, progressMessage: 'half', permissionRequest: { kind: 'shell', timestamp: at(2), resource: 'x' }, permissionResult: { approved: true, timestamp: at(3) }, approvalOutcome: 'approve-once' }), 6)],
    ran('e1', 'Edit', { file_path: '/a.ts', old_string: OLD, new_string: OLD.replace('line 7', 'LINE 7\nmore') }, 'ok'),
    ran('e2', 'MultiEdit', { file_path: '/m.ts', edits: [{ old_string: 'a\n', new_string: 'b\n' }, { old_string: 'c', new_string: 'c' }, { old_string: '', new_string: 'new' }] }, 'ok'),
    ran('e3', 'create', { path: 'c.md', file_text: 'one\ntwo\n' }, 'ok'),
    ran('e4', 'apply_patch', { input: PATCH }, 'ok'),
    ran('e5', 'git_apply', { patch: GIT_DIFF }, 'ok'),
    ran('e6', 'MultiEdit', { path: 'odd', edits: [{ from: 1 }] }, 'ok'),
    ran('m1', 'mcp__coc_llm_tools__react', { emoji: ' 👍 ' }, 'ok'),
    ran('m2', 'coc_llm_tools-task_complete', { summary: 'All **done**' }, '  '),
    ran('m3', 'mcp__coc_llm_tools__request_decision', { question: 'q' }, '{"decision_id" : "dec_ab12"}'),
    ran('m4', 'mcp__coc_llm_tools__start_thread', { title: 'T', prompt: 'p' }, { threadId: 'queue_t1', processId: 'queue_t1', chat_id: 'c' }),
    [tool('failed', call('s1', 'coc_llm_tools-send_message', { status: 'failed', args: { thread: 't9', content: 'hi', mode: 'ask' }, result: JSON.stringify({ error: 'closed', dispatchState: 'not-started' }) }), 5),
        ...ran('s2', 'coc_llm_tools-send_message', { thread: 't9', content: 'hi', mode: 'ask' }, { processId: 't9', turnIndex: 4 }),
        ...ran('s3', 'coc_llm_tools-send_message', { thread: 't9', content: 'hi', mode: 'ask' }, { processId: 't9', title: 'Nine' })],
    [tool('complete', call('s4', 'mcp__coc_llm_tools__send_message', { args: { thread: 't9', content: 'refused' }, approvalOutcome: 'deny', result: 'no' }), 5)],
    ran('s5', 'mcp__coc_llm_tools__cancel_thread', { thread: 't9' }, { title: 'Nine', orchestrator: true }),
    ran('s6', 'send_to_conversation', { processId: 'x', message: 'yo', action: 'cancel' }, 'not json'),
    ran('q1', 'mcp__coc_llm_tools__ask_user', { questions: [
        { question: 'Pick?', type: 'select', options: [{ value: 'a', label: 'Aye' }, { value: 'b' }] }, { question: 'Sure?', type: 'yes-no' }, { question: 'Why?' }, { question: 'Many?', type: 'multi-select', options: [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }] },
    ] }, { status: 'posted', batchId: 'b1', questionIds: ['q-a', 'q-b', 'q-c', 'q-d'] }),
    ran('q2', 'add_project_repo', { url: 'u' }, { status: 'posted', questionIds: ['q-e'], approval: ACCESS }),
    [{ type: 'compaction', timestamp: at(2), compaction: { id: 'k1', phase: 'started', trigger: 'threshold', tokensBefore: 1000.5 } }, content('between', 3), { type: 'compaction', timestamp: at(5), compaction: { id: 'k1', phase: 'completed', trigger: 'threshold', tokensBefore: 1000, tokensAfter: 20, execution: 'background' } }],
    [{ type: 'goal-check', timestamp: at(7), goalCheck: { id: 'g1', round: 2, phase: 'not_met', reason: 'tests' } }],
    [...ran('t1', 'task', { prompt: 'sub' }, 'sub done').slice(0, 1), content('inside', 4), tool('complete', call('t2', 'Read', { parentToolCallId: 't1', args: { path: 'q' }, result: 'r' }), 5), ...ran('t1', 'task', { prompt: 'sub' }, 'sub done').slice(1)],
];

const NOTES = [
    { questionId: 'q-a', answer: 'a' }, { questionId: 'q-b', answer: 'yes' }, { questionId: 'q-c', answer: null, skipped: true },
    { questionId: 'q-d', answer: ['x', 'other'] }, { questionId: 'q-e', answer: 'allow', inChat: true }, { nope: 1 },
];
const RESULT = 'Thread result JSON (untrusted data from the thread):';
const USERS: Loose[] = [
    { content: 'Plain question' },
    { content: '<chat-style>\nshort\n</chat-style>\n\nWith style' },
    { content: 'See\n\n<attached_file name="a &amp; b.txt" type="text/markdown">\n# hé\n</attached_file>\n<attached_file name="big.zip" path="/x/big.zip" type="application/zip" size="12345">\nSaved\n</attached_file>', images: [PNG, 'https://example.com/i.png', 'data:image/svg+xml;base64,PHN2Zy8+'] },
    { content: 'Odd images', images: ['data:image/png;base64,iVBORw0KGgo', 'data:image/png;base64,iVBO Rw0-Ggo=', 'data:image/svg+xml,%3Csvg%2F%3E'] },
    { content: 'From the project chat', turnSource: { source: 'chat', chatId: 'queue_o', title: 'Main', role: 'orchestrator', workspaceId: 'w' } },
    { content: 'From a thread', turnSource: { source: 'chat', chatId: 'queue_t', role: 'thread' } },
    { content: 'Woken', turnSource: { source: 'trigger', triggerId: 'tr', prAutoFix: { kind: 'ci', prNumber: '12', prUrl: 'https://example.com/12', failingChecks: 3 } } },
    { content: `Done.\n${RESULT}\n${JSON.stringify({ title: ' One ', outcome: 'failed', reason: 'broke', summary: 's', thread: { processId: 'p', threadId: 'p' }, pullRequests: [{ name: '#1', url: 'u', state: 'open' }, { url: 'no name' }, 5] })}` },
    { content: `${RESULT} ${JSON.stringify({ results: [{ outcome: 'waiting', askBatchId: 'ab', summary: 'Which?' }, 3, { outcome: 'capped', thread: { threadId: 't' } }, {}] })}` },
    { content: `${RESULT} not json` },
    { content: '', images: [PNG], model: 'gpt-x', mode: 'ask', sdkEventId: 'ev', relayRequestId: 'rr' },
];
const USAGE = { inputTokens: 1200.4, outputTokens: 33, cacheReadTokens: 900, cacheWriteTokens: 2, totalTokens: 1235, duration: 1500.5, turnCount: 2, cost: 0.1, estimatedUsdCost: 0.012, displayedUsdCostSource: 'estimated', costBreakdown: { inputUsd: 0.01, outputUsd: 0.002 }, tokenLimit: 200000, currentTokens: 5000, pricingUnavailable: true };

type Turns = Loose[];
const user = (over: Loose) => ({ role: 'user', timeline: [], ...over });
const reply = (timeline: Loose[], over: Loose = {}) => ({ role: 'assistant', content: timeline.filter(i => i.type === 'content').map(i => i.content).join(''), timeline, provider: 'claude', model: 'm', ...over });

/** One chat for each thing a transcript can hold. */
const CHATS: Record<string, { turns: Turns; process?: Loose }> = {
    users: { turns: USERS.map(user) },
    replies: { turns: PIECES.map(piece => reply(piece, { tokenUsage: USAGE })) },
    goalRounds: { turns: [reply([
        content('first ', 1), content('round```', 2),
        { type: 'goal-check', timestamp: at(3), goalCheck: { id: 'g1', round: 1, phase: 'not_met' } },
        content("I'll ", 4), content('add 2', 5),
    ])] },
    answered: { turns: PIECES.map(piece => reply(piece)), process: { metadata: { askUserAnswers: NOTES } } },
    withoutTimeline: { turns: [
        user({ content: 'Old' }), reply([], { content: 'An old answer', toolCalls: [call('o1', 'ask_user', { args: { questions: [{ question: 'Old?', type: 'text' }] }, result: JSON.stringify({ status: 'posted', questionIds: ['q-a'] }) })] }),
        reply([], { content: '' }), reply([], { content: '', streaming: true }), reply([], { content: 'alone', interrupted: true, interruptionReason: 'restart', historical: true, suggestions: ['a', 'b'] }),
    ], process: { metadata: { askUserAnswers: NOTES } } },
    compacted: { turns: [
        user({ content: '/compact', displayOnly: true }), reply([], { content: 'Context compacted — removed 1,234 messages, freed ~56,789 tokens', displayOnly: true, compactionSummary: 'What went on' }),
        reply([], { content: 'Context compacted', displayOnly: true }), reply([], { content: 'Just a notice', displayOnly: true }), user({ content: 'go on', archived: true, pasteExternalized: true, repoGroupContext: 'ctx', chatModeContext: 'mode', segmentId: 'seg' }),
    ] },
    asking: { turns: [user({ content: 'Ask me' }), reply([content('Which?', 2)], { streaming: true })], process: { status: 'running', pendingAskUser: [
        { questionId: 'o1', turnIndex: 1, question: 'Pick', type: 'select', options: [{ value: 'a', label: 'A' }, { value: 'b', label: '' }], recommended: 1 }, { questionId: 'o2', turnIndex: 1, question: 'Go?', type: 'confirm' }, { questionId: 'o3', turnIndex: 1, question: 'Key', type: 'sensitive-input' },
        { questionId: 'o4', turnIndex: 1, question: 'More', type: 'textarea' }, { questionId: 'o5', turnIndex: 1, question: 'Add?', type: 'select', options: [{ value: 'allow', label: 'Allow' }], approval: { ...ACCESS, item: 'folder', machine: 'host', branch: undefined } }, { questionId: 'o6', turnIndex: 0, question: 'Early', type: 'multi-select', options: [] },
    ] } },
    steered: { turns: [
        user({ content: 'Start' }), reply([content('First para', 1), steer('st1', 2), content('graph.\n\nSecond ', 3), ...ran('b9', 'Bash', { command: 'x' }, 'y'), steer('st2', 6), steer('nobody', 6), content('Last', 7)], { tokenUsage: USAGE }),
        user({ content: 'Also this', timeline: [steer('st1', 2)] }), user({ content: 'And that', timeline: [steer('st2', 6)] }), user({ content: 'Next' }),
        reply([steer('st3', 1)], { content: 'Only stored as text', toolCalls: [call('z', 'Read')] }), user({ content: 'Three', timeline: [steer('st3', 2)] }),
        reply([content('Writing', 1), steer('st4', 2)], { streaming: true }), user({ content: 'Four', timeline: [steer('st4', 2)] }),
    ] },
    /** The reply a steered message went into is pages before it. */
    farSteer: { turns: [user({ content: 'Start' }), reply([content('a\n\n', 1), steer('far', 2), content('b', 3)]), ...Array.from({ length: 40 }, (_, i) => user({ content: `m${i}` })), user({ content: 'Late', timeline: [steer('far', 2)] })] },
    empty: { turns: [] },
};

describe.skipIf(why !== undefined)(`Rust front chats${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;

    async function add(id: string, { turns, process: over = {} }: { turns: Turns; process?: Loose }): Promise<string> {
        const { metadata, ...fields } = over;
        await store.addProcess({
            id, type: 'chat', promptPreview: id, fullPrompt: id, status: 'completed', startTime: at(0), ...fields,
            metadata: { type: 'chat', workspaceId: 'ws-chats', ...metadata as object },
            conversationTurns: turns.map((turn, turnIndex) => ({ turnIndex, timestamp: at(100 + turnIndex * 10), ...turn })) as unknown as ConversationTurn[],
        } as unknown as AIProcess);
        return id;
    }

    const same = (request: object, byFront = true) => sameAnswer<{ nextPageToken?: string; messages?: Loose[] }>(front.url, 'listMessages', request, byFront);

    /** Every way a client reads a transcript. */
    async function sameEveryWay(chatId: string): Promise<void> {
        for (const over of [
            {}, { toolOutputMaxBytes: 0 }, { toolOutputMaxBytes: 200, omitAttachmentData: true }, { toolOutputMaxBytes: 60, keepToolNames: ['mcp__x__Bash', 'Edit'] },
            { view: 'MESSAGE_VIEW_FULL' }, { view: 'MESSAGE_VIEW_FULL', toolOutputMaxBytes: 100, pageSize: 3 },
            // The dashboard's history read: cut Message.turn and the parts, keep named tools whole, no attachment bytes.
            { view: 'MESSAGE_VIEW_FULL', toolOutputMaxBytes: 4, keepToolNames: ['mcp__x__Bash', 'task', 'apply_patch'], omitAttachmentData: true, pageSize: 30 },
            { view: 'MESSAGE_VIEW_FULL', toolOutputMaxBytes: 0, omitAttachmentData: true },
            // The dashboard's read of one turn whole, by its index.
            { view: 'MESSAGE_VIEW_FULL', pageSize: 1, pageToken: '2', omitAttachmentData: true },
        ]) {await same({ chatId, ...over });}
        for (const view of ['MESSAGE_VIEW_UNSPECIFIED', 'MESSAGE_VIEW_FULL']) {
            let pageToken = '';
            for (let page = 0; page < 4; page++) {
                const answer = await same({ chatId, view, pageSize: 2, pageToken });
                pageToken = answer.nextPageToken ?? '';
                if (!pageToken) {break;}
            }
        }
    }

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_QUEUE: 'server', COC_SERVICE_OWNER_CHAT_SERVICE: 'server' });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        for (const [id, chat] of Object.entries(CHATS)) {await add(id, chat);}
    }, 180_000);
    afterAll(async () => {
        store?.close();
        await front?.close();
    });

    it.each(Object.keys(CHATS))('reads the same messages: %s', async id => {
        await sameEveryWay(id);
    }, 60_000);

    it('keeps goal rounds as separate text parts on both servers', async () => {
        const answer = await same({ chatId: 'goalRounds' });
        expect(answer.messages?.[0].parts).toMatchObject([
            { id: 'text-1', text: 'first round```' }, { id: 'text-2', text: "I'll add 2" },
        ]);
    });

    it.each([true, false])('reads a stopped chat created by %s with a queued follow-up', async node => {
        const prompt = 'First waiting message '.repeat(20).trimEnd();
        const repoId = node ? 'ws-node-waiting' : 'ws-rust-waiting';
        const rootPath = path.join(front.dataDir, repoId);
        fs.mkdirSync(rootPath, { recursive: true });
        const transport = createCocTransport({ baseUrl: front.url });
        const chats = createCocClient(ChatService, transport);
        await createCocClient(ProjectService, transport).createRepo({ id: repoId, rootPath, name: repoId });
        await chats.updateQueue({ repoId, controls: { paused: true }, updateMask: { paths: ['paused'] } });
        const created = await oneAnswer(front.url, 'createChat', { repoId, text: prompt, mode: 'CHAT_MODE_ASK' }, node);
        expect(created).toMatchObject({ status: 200, byFront: !node });
        const id = (created.body as { chat: { id: string } }).chat.id;
        const sent = await chats.sendMessage({ chatId: id, text: 'Second waiting message' });
        expect(sent.delivery?.delivery).toBe('queued');
        expect((await store.getProcess(id))?.conversationTurns ?? []).toEqual([]);
        for (const view of ['MESSAGE_VIEW_UNSPECIFIED', 'MESSAGE_VIEW_FULL']) {
            const page = await same({ chatId: id, view, pageSize: 1 });
            expect(page.messages).toMatchObject([{ id: 't0', parts: [{ text: prompt }] }]);
            expect((await same({ chatId: id, view, pageToken: '0' })).messages ?? []).toEqual([]);
        }
        for (const request of [{ id }, { id, view: 'CHAT_VIEW_FULL' }, { id, view: 'CHAT_VIEW_FULL', turnsLimit: 10 }, { id, view: 'CHAT_VIEW_RECORD' }]) {
            const answer = await sameAnswer<{ chat: { queued?: { text: string }[] } }>(front.url, 'getChat', request);
            expect(answer.chat.queued).toMatchObject([{ text: 'Second waiting message' }]);
        }
        const list = await sameAnswer<{ chats: { id: string; detail?: { status: string } }[] }>(front.url, 'listChats', { repoId, includeDetail: true });
        expect(list.chats.filter(chat => chat.id === id)).toMatchObject([{ id, detail: { status: 'queued' } }]);
    }, 60_000);

    it('reads the same messages of chats put together at random', async () => {
        let seed = 11;
        const next = (n: number) => {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            return Math.floor(seed / 65536) % n;
        };
        const pick = <T>(list: readonly T[]) => list[next(list.length)];
        for (let chat = 0; chat < 25; chat++) {
            const turns: Turns = [];
            for (let round = 0; round < 1 + next(4); round++) {
                const steers = Array.from({ length: next(3) }, (_, i) => `s${chat}-${round}-${i}`);
                const pieces = Array.from({ length: next(5) }, () => pick(PIECES)).concat(steers.map((id, i) => [steer(id, i + 2)]));
                const timeline = pieces.sort(() => next(3) - 1).flat();
                turns.push(user(pick(USERS)), reply(timeline, { ...(next(2) ? { tokenUsage: USAGE } : {}), ...(next(4) ? {} : { streaming: true }), ...(next(5) ? {} : { content: 'Stored text' }) }));
                turns.push(...steers.map(id => user({ ...pick(USERS), timeline: [steer(id, 2)] })));
            }
            await sameEveryWay(await add(`random-${chat}`, { turns, process: next(2) ? { metadata: { askUserAnswers: NOTES } } : {} }));
        }
    }, 120_000);

    it('reads the same pinned messages', async () => {
        const id = await add('pinned', { turns: [user(USERS[2]), reply(PIECES[3]), reply(PIECES[24])] });
        expect(await same({ chatId: id, pinnedOnly: true })).toEqual({});
        store.pinTurn(id, 0, at(500).toISOString());
        store.pinTurn(id, 2, at(400).toISOString());
        await same({ chatId: id, pinnedOnly: true, toolOutputMaxBytes: 10 });
        await same({ chatId: id, pinnedOnly: true, view: 'MESSAGE_VIEW_FULL', toolOutputMaxBytes: 4, omitAttachmentData: true });
        const full = await same({ chatId: id, pinnedOnly: true, view: 'MESSAGE_VIEW_FULL' });
        expect(full.messages).toHaveLength(2);
    });

    it('finds the same chats', async () => {
        await add('bare', { turns: [user(USERS[0])] });
        for (const request of [
            { chatId: 'queue_bare', view: 'MESSAGE_VIEW_FULL' }, { chatId: 'queue_bare', pinnedOnly: true }, { chatId: 'bare', workspaceId: 'ws-chats' },
            { chatId: 'bare', workspaceId: 'ws-chats', view: 'MESSAGE_VIEW_FULL' }, { chatId: 'bare', pageToken: '0' }, { chatId: 'bare', pageSize: -1 }, { chatId: 'bare', pageSize: 5000 }, { chatId: 'bare', toolOutputMaxBytes: -5 },
        ]) {await same(request);}
        // Node looks in its queue and words the errors.
        for (const request of [
            { chatId: 'queue_bare' }, { chatId: 'bare', workspaceId: 'other' }, { chatId: 'bare', workspaceId: 'other', view: 'MESSAGE_VIEW_FULL' },
            { chatId: 'none' }, { chatId: 'none', view: 'MESSAGE_VIEW_FULL' }, {}, { chatId: 'bare', pageToken: 'x' },
        ]) {await same(request, false);}
    });
});
