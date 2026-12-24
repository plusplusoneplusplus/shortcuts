/**
 * Search, attachments, recent prompts and chat groups must be the same whoever
 * reads them: coc-server's and Node's answers must match byte for byte.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GLOBAL_WORKSPACE_ID, SqliteTaskGroupStore, createRepoGroup } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { CHATS, addChat, at, ended, iso, mixed, numbers, reply, type Loose } from './front-chats';
import { oneAnswer, sameAnswer, type ChatMethod } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const WORDS = ['needle', 'Needle', '**needle**', '[needle](http://x)', 'näedle', '😀', 'other', 'words', 'x\n- item', '`code`', '# Head', 'İstanbul', 'snake_needle_case'];

interface Found { results?: (Loose & { chat: Loose; messageId?: string })[]; total?: number }

describe.skipIf(why !== undefined)(`Rust front chat search${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    let project: string;

    const same = <T = Loose>(method: ChatMethod, request: object, byFront = true) => sameAnswer<T>(front.url, method, request, byFront);
    const search = (request: object) => same<Found>('searchChats', request);

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server', COC_SERVICE_OWNER_CHAT_SERVICE: 'server' });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        project = (await createRepoGroup(front.dataDir, store, { name: 'P', members: [] })).id;
        for (const [id, chat] of Object.entries(CHATS)) {await addChat(store, id, id < 'm' ? GLOBAL_WORKSPACE_ID : project, chat);}
        const next = numbers(5);
        const words = () => Array.from({ length: 3 + next(60) }, () => WORDS[next(WORDS.length)]).join(' ');
        for (let chat = 0; chat < 40; chat++) {
            await addChat(store, `random-${chat}`, [GLOBAL_WORKSPACE_ID, project, 'ws-repo'][next(3)], {
                ...mixed(next, Object.values(CHATS)), title: next(3) ? words() : undefined, lastMessagePreview: next(2) ? words() : undefined,
                conversationTurns: Array.from({ length: next(4) }, () => reply({ content: words() })),
            });
        }
    }, 180_000);
    afterAll(async () => {
        store?.close();
        await front?.close();
    });

    it('finds the same chats', async () => {
        expect((await search({ query: 'needle' })).results?.length).toBeGreaterThan(10);
        const kinds = new Set((await search({ query: 'needle', limit: 100 })).results?.map(found => !!found.messageId));
        expect([...kinds].sort()).toEqual([false, true]);
        for (const query of ['  NEEDLE ', 'needle other', 'Prompt of', 'näedle', '😀', 'i̇stanbul', 'İSTANBUL', 'code', 'item', 'case', 'Mine', 'needle*', '"needle', 'nee-dle', 'nothing at all', '', ' ', '*', "it's", 'a.b', 'needle AND', 'NEAR', 'OR needle', 'needle/other', 'a,b', 'words + other', '#']) {
            for (const over of [{}, { projectId: project }, { limit: 3 }, { limit: 500 }, { limit: -1 }, { projectId: 'none' }]) {await search({ query, ...over });}
        }
    }, 120_000);

    it('finds the same messages', async () => {
        const all = await search({ query: 'needle', messagesOnly: true, limit: 200 });
        expect(all.total).toBe(all.results?.length);
        for (const over of [
            {}, { limit: 4 }, { limit: 4, offset: 6 }, { offset: -2 }, { limit: 900 }, { offset: 9000 }, { workspaceId: 'ws-repo' }, { workspaceId: project, statusIn: ['completed', 'odd'] },
            { statusIn: ['odd'] }, { type: 'chat' }, { type: 'none' }, { since: iso(40) }, { until: iso(50) }, { since: iso(10), until: '2026-01-02T03:05:00.0675Z' },
        ]) {await search({ query: 'needle', messagesOnly: true, ...over });}
        for (const query of ['', '  ', 'needle other', "it's", 'needle AND', '*']) {await search({ query, messagesOnly: true });}
    }, 60_000);

    it('finds punctuation and quoted phrases through both servers', async () => {
        await addChat(store, 'literal-search', project, { ...ended, conversationTurns: [
            reply({ content: 'Literal marker node.js 100% C++ and exact phrase' }),
        ] });
        for (const query of ['node.js', '100%', 'C++', '"exact phrase"']) {
            const result = await search({ query, messagesOnly: true, workspaceId: project });
            expect(result.results?.some(hit => hit.chat.id === 'literal-search'), query).toBe(true);
        }
        const absent = await search({ query: '"phrase exact"', messagesOnly: true, workspaceId: project });
        expect(absent.results?.some(hit => hit.chat.id === 'literal-search')).toBeFalsy();
    });

    it('reads the same attachments', async () => {
        const saved = path.join(front.dataDir, 'saved.bin');
        fs.writeFileSync(saved, Buffer.from([0, 255, 10, 13]));
        const file = (name: string, over: string, content = 'Saved') => `<attached_file name="${name}"${over}>\n${content}\n</attached_file>`;
        const content = ['See\n', file('a &amp; b.txt', ' type="text/markdown"', '# hé 😀'), file('s.bin', ` path="${saved}" type="application/zip" size="4"`), file('gone', ' path="/none/x" size="5"'), file('dir', ` path="${front.dataDir}" size="5"`)].join('\n');
        const chatId = await addChat(store, 'attached', project, { ...ended, conversationTurns: [
            { role: 'user', timeline: [], content, images: [PNG, 'https://example.com/i.png', PNG] }, reply({}), { role: 'user', timeline: [], content: '', images: [PNG] },
        ] });
        const get = (messageId: string, attachmentId: string, over: object = {}) => same<{ attachment?: { data?: string } }>('getAttachment', { chatId, messageId, attachmentId, ...over });
        expect((await get('t1', 'a4')).attachment?.data).toBe('AP8KDQ==');
        for (const id of ['a1', 'a2', 'a3', 'a5', 'a6', 'a7', 'a0', 'a01', '', 'x']) {await get('t1', id);}
        for (const message of ['t3', 't1.2', 't0', 't2', 't9', 'x', '', 't1.', 't01']) {await get(message, 'a1');}
        await get('t1', 'a1', { chatId: 'none' });
        await get('t1', 'a1', { chatId: 'queue_attached' });
    });

    it('lists the same recent prompts', async () => {
        const { prompts } = await same<{ prompts?: string[] }>('listRecentPrompts', { projectId: project });
        expect(prompts?.length).toBeGreaterThan(5);
        for (const request of [{}, { projectId: 'none' }, { projectId: project, limit: 2 }, { projectId: project, limit: 900 }, { projectId: project, limit: -3 }, { projectId: GLOBAL_WORKSPACE_ID }]) {await same('listRecentPrompts', request);}
    });

    it('lists the same chat groups', async () => {
        const groups = new SqliteTaskGroupStore(store.getDatabase());
        const add = (workspaceId: string, groupId: string, over: Loose = {}) => {
            groups.upsertGroup({ workspaceId, groupId, type: 'ralph', status: 'running', createdAt: iso(1), updatedAt: iso(2), ...over } as Parameters<SqliteTaskGroupStore['upsertGroup']>[0]);
        };
        add(project, 'g1', { title: 'Loop', originProcessId: 'main', extra: { z: 1, a: { y: [1, null, 'x'], b: true }, 10: 'ten', 2: 'two' } });
        add(project, 'g2', { type: 'dream', status: 'completed', hidden: true, completedAt: iso(9), updatedAt: iso(8), extra: {} });
        add(project, 'g3', { type: 'dream', updatedAt: iso(5) });
        add(GLOBAL_WORKSPACE_ID, 'g4');
        const link = (over: Loose) => groups.linkChild(project, 'g1', { role: 'iteration', ...over } as Parameters<SqliteTaskGroupStore['linkChild']>[2]);
        link({ processId: 'p1', taskId: 't1', itemKey: '0', memberIndex: 1, linkedAt: at(3).toISOString() });
        link({ taskId: 't2', memberIndex: 0 });
        link({ role: 'generation', processId: 'p3' });
        const listed = await same<{ groups?: Loose[] }>('listChatGroups', { projectId: project, includeHidden: true });
        expect(listed.groups).toHaveLength(3);
        for (const request of [{}, { projectId: project }, { projectId: project, type: ' dream ' }, { projectId: project, type: 'dream', includeHidden: true }, { projectId: 'none' }]) {await same('listChatGroups', request);}
        // A time that is no date is left out.
        add('odd', 'g5', { createdAt: 'not a date' });
        await same('listChatGroups', { projectId: 'odd' });
    });

    it('reports database failures from both servers', async () => {
        store.getDatabase().exec('DROP TABLE conversation_search');
        for (const node of [false, true]) {
            for (const messagesOnly of [false, true]) {
                const answer = await oneAnswer(front.url, 'searchChats', { query: 'needle', messagesOnly }, node);
                expect(answer.status).not.toBe(200);
                expect(JSON.stringify(answer.body)).toContain('conversation_search');
            }
        }
    });
});
