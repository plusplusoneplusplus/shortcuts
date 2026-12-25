/**
 * A change of a chat's record must do the same whoever makes it: each change is
 * made to one chat by coc-server and to its twin by Node, and the answers, the
 * stored records and what open pages are told must match.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { ChatLayout, createRepoGroup } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { CHATS, addChat, ended, iso, reply, type Loose } from './front-chats';
import { oneAnswer, type ChatMethod } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const REFUSED = { id: 'dec_2', kind: 'not-authorized', question: 'No', options: [], recommended: 0, state: 'open', createdAt: iso(5) };

describe.skipIf(why !== undefined)(`Rust front chat changes${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    let project: string;
    let folder: string;
    let page: WebSocket;
    const events: Loose[] = [];
    let twins = 0;

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server', COC_SERVICE_OWNER_CHAT_SERVICE: 'server',
            // Some changes stay with a Node server that owns the queue.
            ...(process.env.COC_CONFORMANCE_OWNERS === 'all' ? {} : { COC_STORE_OWNER_QUEUE: 'node' }),
        });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        project = (await createRepoGroup(front.dataDir, store, { name: 'P', members: [] })).id;
        folder = new ChatLayout(store.getDatabase()).createFolder(project, { name: 'F' }).id;
        page = new WebSocket(`${front.url.replace('http', 'ws')}/ws`);
        page.on('message', data => { events.push(JSON.parse(String(data)) as Loose); });
        await new Promise((resolve, reject) => { page.once('open', resolve); page.once('error', reject); });
    }, 180_000);
    afterAll(async () => {
        page?.close();
        store?.close();
        await front?.close();
    });

    /**
     * Wait until the page has heard everything told so far. A pong is not enough
     * when coc-server serves the page: what Node tells it comes on another
     * stream. So Node marks another chat read, and its news comes after the rest.
     */
    let marks = 0;
    async function heardAll(): Promise<void> {
        const marker = 'heard-marker';
        if (marks === 0) {await addChat(store, marker, project, ended);}
        const heard = events.length;
        const request = { chat: { id: marker, unread: ++marks % 2 === 0 }, updateMask: 'unread' };
        await oneAnswer(front.url, 'updateChat', request, true);
        await vi.waitFor(() => expect(events.slice(heard).some(event => JSON.stringify(event).includes(marker))).toBe(true), { timeout: 10_000, interval: 5 });
    }

    /** Without the chat's own id and with every time of now as one word. */
    const plain = (value: unknown, id: string) => JSON.parse(JSON.stringify(value ?? null)
        .replaceAll(id, 'ID').replace(/"20(?!26-01-02)\d\d-\d\d-\d\dT[\d:.]+Z"/g, '"NOW"')) as unknown;

    /** Make the changes to a chat with coc-server and to its twin with Node. */
    async function same(chat: Loose, changes: { method?: ChatMethod; request: (id: string) => object }[], byFront = true): Promise<Loose> {
        const seen: unknown[] = [];
        for (const node of [false, true]) {
            const id = await addChat(store, `twin-${++twins}`, project, chat);
            const answers = [];
            const pages: Loose[] = [];
            for (const { method = 'updateChat', request } of changes) {
                events.length = 0;
                const answer = await oneAnswer(front.url, method, request(id), node);
                expect(answer.byFront).toBe(byFront && !node);
                answers.push({ status: answer.status, body: answer.body });
                await heardAll();
                // Node may tell of one request in steps; coc-server tells of the result.
                pages.push(...events.filter(event => JSON.stringify(event).includes(id)).slice(-1));
            }
            const record = await store.getProcess(id);
            seen.push(plain({ answers, record, seen: store.getSeenMap(project)[id], pages }, id));
        }
        expect(seen[0]).toEqual(seen[1]);
        return seen[0] as Loose;
    }
    const change = (updateMask: string, fields: Loose = {}) => ({ request: (id: string) => ({ chat: { id, ...fields }, updateMask }) });

    // Any change makes Node drop the past retry of `usageLimit` a moment later, before or after the answer is read.
    it.each(Object.keys(CHATS).filter(name => name !== 'usageLimit'))('makes the same changes to a chat: %s', async name => {
        await same(CHATS[name], [
            change('title,pinned', { title: '  Mine  ', pinned: true }), change('archived', { archived: true }), change('pinned', { pinned: true }), change('unread'),
            change('unread', { unread: true }), change('state', { state: 'CHAT_STATE_DONE' }), change('state', { state: 'CHAT_STATE_IDLE' }),
            change('title,pinned,archived', { archived: true }), change('archived'),
        ]);
    }, 60_000);

    it('tells the open pages about a rename and an archive, not about a pin', async () => {
        const named = await same(ended, [change('title', { title: 'New' }), change('archived', { archived: true })]);
        expect(named.pages).toEqual([expect.objectContaining({ type: 'process-updated' }), expect.objectContaining({ type: 'process-updated' })]);
        expect((await same(ended, [change('pinned', { pinned: true })])).pages).toEqual([]);
    });

    it('files a chat in a folder and takes it out', async () => {
        const { answers } = await same(ended, [change('folderId', { folderId: folder }), change('folderId')]) as { answers: { body: { chat: Loose } }[] };
        expect(answers.map(({ body }) => body.chat.folderId)).toEqual([folder, undefined]);
    });

    it('closes a refused push when the chat is resolved', async () => {
        const { record } = await same({ ...ended, decisions: [REFUSED, { ...REFUSED, id: 'dec_3', kind: undefined }] }, [change('state', { state: 'CHAT_STATE_DONE' })]) as { record: Loose };
        expect(record.decisions).toMatchObject([{ state: 'closed', settledAt: 'NOW' }, { state: 'open' }]);
    });

    it('refuses the same changes', async () => {
        const { answers } = await same(ended, [
            change('title', { title: 'x'.repeat(81) }), change('state', { state: 'CHAT_STATE_FAILED' }), change('folderId', { folderId: 'none' }),
            { request: () => ({ updateMask: 'title' }) },
        ]) as { answers: { status: number }[] };
        expect(answers.map(({ status }) => status)).toEqual([400, 400, 404, 400]);
    });

    it('keeps nothing of a refused change', async () => {
        const id = await addChat(store, 'whole', project, ended);
        expect(await oneAnswer(front.url, 'updateChat', { chat: { id, title: 'New', folderId: 'none' }, updateMask: 'title,folderId' })).toMatchObject({ status: 404, byFront: true });
        expect((await store.getProcess(id))?.customTitle).toBeUndefined();
    });

    // With everything on, coc-server makes these changes too.
    it.skipIf(process.env.COC_CONFORMANCE_OWNERS === 'all')('leaves the rest to Node', async () => {
        await same(ended, [
            change('metadata', { metadata: { a: 1 } }), change('title,metadata', { title: 'x', metadata: { a: 1 } }), change('autoCompact', { autoCompact: { enabled: true, thresholdTokens: '50000' } }),
            change('nothing'), { request: () => ({ chat: { id: 'none' }, updateMask: 'title' }) },
        ], false);
    });

    it('marks the same messages', async () => {
        const mark = (updateMask: string, fields: Loose = {}) => ({ method: 'updateMessage' as const, request: (chatId: string) => ({ message: { chatId, id: 't1.2', ...fields }, updateMask }) });
        await same({ ...ended, conversationTurns: [reply({ content: 'Yes' })] }, [
            mark('pinned', { pinned: true }), mark('archived', { archived: true }), mark('pinned,archived', { pinned: true, archived: true }), mark('pinned'), mark('archived'),
            mark('pinned', { id: 't9' }), mark('pinned', { id: 'x' }), mark('pinned', { chatId: 'none' }), mark(''),
        ]);
    });
});
