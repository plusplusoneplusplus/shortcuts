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
    /** Every message of the page, in the order it came, for a failure's report. */
    const heardInOrder: string[] = [];
    let twins = 0;
    let marker: string;
    let marks = 0;

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server', COC_SERVICE_OWNER_CHAT_SERVICE: 'server',
        });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        project = (await createRepoGroup(front.dataDir, store, { name: 'P', members: [] })).id;
        folder = new ChatLayout(store.getDatabase()).createFolder(project, { name: 'F' }).id;
        marker = await addChat(store, 'marker', project, ended);
        page = new WebSocket(`${front.url.replace('http', 'ws')}/ws`);
        page.on('message', data => {
            events.push(JSON.parse(String(data)) as Loose);
            heardInOrder.push(String(data));
        });
        await new Promise((resolve, reject) => { page.once('open', resolve); page.once('error', reject); });
    }, 180_000);
    afterAll(async () => {
        page?.close();
        store?.close();
        await front?.close();
    });

    /** Without the chat's own id and with every time of now as one word. */
    const plain = (value: unknown, id: string) => JSON.parse(JSON.stringify(value ?? null)
        .replaceAll(id, 'ID').replace(/"20(?!26-01-02)\d\d-\d\d-\d\dT[\d:.]+Z"/g, '"NOW"')) as unknown;

    /** Until the page has heard everything so far: updates come in order, so a later one is the last. */
    async function heard(): Promise<void> {
        const title = `Mark ${++marks}`;
        await oneAnswer(front.url, 'updateChat', { chat: { id: marker, title }, updateMask: 'title' });
        await vi.waitFor(() => expect(JSON.stringify(events)).toContain(`"${title}"`), { timeout: 10_000, interval: 5 });
    }

    /** Make the changes to a chat with coc-server and to its twin with Node. */
    async function same(chat: Loose, changes: { method?: ChatMethod; request: (id: string) => object }[], byFront = true): Promise<Loose> {
        const seen: unknown[] = [];
        const told: string[] = [];
        for (const node of [false, true]) {
            const id = await addChat(store, `twin-${++twins}`, project, chat);
            const answers = [];
            const pages: Loose[] = [];
            const from = heardInOrder.length;
            for (const { method = 'updateChat', request } of changes) {
                events.length = 0;
                const answer = await oneAnswer(front.url, method, request(id), node);
                expect(answer.byFront).toBe(byFront && !node);
                answers.push({ status: answer.status, body: answer.body });
                await heard();
                // Node may tell of one request in steps; coc-server tells of the result.
                pages.push(...events.filter(event => JSON.stringify(event).includes(id)).slice(-1));
            }
            // Anything the page hears of the chat after the last mark came late.
            await heard();
            told.push(`run ${told.length + 1}:`, ...heardInOrder.slice(from).filter(text => text.includes(id) || text.includes(marker)));
            const record = await store.getProcess(id);
            seen.push(plain({ answers, record, seen: store.getSeenMap(project)[id], pages }, id));
        }
        // On a difference: what the page heard of the twins and the marks, in order, and what coc-server said of its events.
        const said = front.log().split('\n').filter(line => /did not take the event|page updates/.test(line));
        expect(seen[0], [...told, ...said].join('\n')).toEqual(seen[1]);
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

    it('makes the other changes too, and refuses the same', async () => {
        await same(ended, [
            change('metadata', { metadata: { a: 1 } }), change('title,metadata', { title: 'x', metadata: { a: 1 } }), change('autoCompact', { autoCompact: { enabled: true, thresholdTokens: '50000' } }),
            change('nothing'), { request: () => ({ chat: { id: 'none' }, updateMask: 'title' }) },
        ]);
    });

    it('marks the same messages', async () => {
        const mark = (updateMask: string, fields: Loose = {}) => ({ method: 'updateMessage' as const, request: (chatId: string) => ({ message: { chatId, id: 't1.2', ...fields }, updateMask }) });
        await same({ ...ended, conversationTurns: [reply({ content: 'Yes' })] }, [
            mark('pinned', { pinned: true }), mark('archived', { archived: true }), mark('pinned,archived', { pinned: true, archived: true }), mark('pinned'), mark('archived'),
            mark('pinned', { id: 't9' }), mark('pinned', { id: 'x' }), mark('pinned', { chatId: 'none' }), mark(''),
        ]);
    });
});
