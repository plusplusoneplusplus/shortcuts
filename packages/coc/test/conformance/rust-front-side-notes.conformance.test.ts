/**
 * Quick Ask must be the same whoever serves it: listing, asking, following up
 * and deleting side notes, and the answers that are not kept. Compares
 * coc-server's and Node's answers, what each asks the model (made up,
 * `side-note-control.mjs`) and what each stores.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSideNotesManager } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { addChat, ended } from './front-chats';
import { oneAnswer, sameAnswer, type ChatMethod } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

type Loose = Record<string, any>;

const why = rustFrontUnavailable();
/** Node serves the first chat, coc-server the second. */
const CHATS = ['chat-node', 'chat-ours'];
const WS = 'ws-notes';
const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const anchor = { selectedText: '  a dangling pointer 😀 ', contextBefore: `${'b'.repeat(500)}😀`, contextAfter: `😀${'a'.repeat(500)}` };

describe.skipIf(why !== undefined)(`Rust front side notes${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    let notes: ChatSideNotesManager;
    let logs: string;
    let log: string;
    /** The servers' own temp folder. */
    let temp: string;

    beforeAll(async () => {
        logs = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-side-notes-'));
        log = path.join(logs, 'log');
        temp = path.join(logs, 'temp');
        fs.mkdirSync(temp);
        front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_QUEUE: 'server', COC_SERVICE_OWNER_CHAT_SERVICE: 'server',
            COC_SIDE_NOTE_LOG: log, TMPDIR: temp, TEMP: temp,
            NODE_OPTIONS: `--import=${pathToFileURL(path.join(__dirname, 'side-note-control.mjs')).href}`,
        });
        notes = new ChatSideNotesManager(front.dataDir);
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        const rootPath = path.join(front.dataDir, 'checkout');
        fs.mkdirSync(rootPath);
        await store.registerWorkspace({ id: WS, name: 'Notes', rootPath });
        for (const id of CHATS) {await addChat(store, id, WS, ended);}
    }, 180_000);
    beforeEach(() => {
        useModel(undefined);
        fs.writeFileSync(log, '');
        fs.rmSync(`${log}.open`, { force: true });
    });
    afterAll(async () => {
        store?.close();
        await front?.close();
        fs.rmSync(logs, { recursive: true, force: true });
    });

    function useModel(quickAsk: string | undefined): void {
        const file = path.join(front.dataDir, 'repos', WS, 'preferences.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(quickAsk ? { defaultModels: { quickAsk } } : {}));
    }

    /** Without what differs between two runs: the chat, ids and times. */
    const alike = (value: unknown, chat: string) => JSON.parse(JSON.stringify(value).replaceAll(chat, 'CHAT')
        .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'ID').replace(/20\d\d-\d\d-\d\dT[\d:.]+Z/g, 'TIME')) as unknown;

    /** The same request to both servers, each about its own chat; coc-server's answer and what the model was asked. */
    async function same(method: ChatMethod, request: (chat: string, at: number) => object): Promise<{ status: number; body: Loose; asked: Loose[] }> {
        const runs = [];
        for (const [at, chat] of CHATS.entries()) {
            fs.writeFileSync(log, '');
            const { status, body, byFront } = await oneAnswer(front.url, method, request(chat, at), at === 0);
            if (JSON.stringify(body) !== '{}') {expect(byFront, method).toBe(at === 1);}
            const asked = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Loose);
            runs.push({ chat, status, body: body as Loose, asked, stored: await notes.list(WS, chat) });
        }
        const [nodes, ours] = runs.map(({ chat, ...run }) => alike(run, chat));
        expect(ours, JSON.stringify(request('CHAT', 1))).toEqual(nodes);
        return runs[1];
    }

    const ask = (sideNote: object, over: object = {}) => same('sendMessage', chatId => ({ chatId, workspaceId: WS, sideNote, ...over }));
    const quick = (sideNote: object, over: object = {}) => same('sendMessage', () => ({ workspaceId: WS, sideNote, ...over }));
    const list = (chat: string, workspaceId = WS) => sameAnswer<{ messages?: Loose[] }>(front.url, 'listMessages', { chatId: chat, workspaceId, sideNotesOnly: true });

    it('keeps a note, its follow-ups and their limit alike', async () => {
        const plain = await ask({ turnIndex: 1, anchor });
        expect(plain.body.message).toMatchObject({ role: 'ROLE_SIDE_NOTE', sideNote: { turnIndex: 1, anchor: { selectedText: 'a dangling pointer 😀' } } });
        expect(plain.asked).toHaveLength(1);
        await ask({ turnIndex: 0, anchor: { selectedText: 'ok' } }, { text: '  Why? \n' });
        const ids = await Promise.all(CHATS.map(async chat => (await notes.list(WS, chat)).map(note => note.id)));
        const reply = (text: string, id?: string) => same('sendMessage', (chatId, at) => ({ chatId, workspaceId: WS, text, sideNote: { sideNoteId: id ?? ids[at][0] } }));
        for (let turn = 2; turn <= 10; turn++) {expect((await reply(` And ${turn}? `)).status).toBe(200);}
        const full = await reply('One more?');
        expect([full.body.code, full.asked]).toEqual(['resource_exhausted', []]);
        expect((await reply('  ')).body.code).toBe('invalid_argument');
        expect((await reply('Hi', 'gone')).body.code).toBe('not_found');
        for (const chat of [...CHATS, 'none', '']) {await list(chat);}
        expect((await list(CHATS[1])).messages).toHaveLength(2);
        for (const workspace of ['', '../x']) {await list(CHATS[1], workspace);}

        const remove = (id?: string) => same('deleteMessage', (chatId, at) => ({ chatId, workspaceId: WS, messageId: id ?? ids[at][0] }));
        expect((await remove()).status).toBe(200);
        expect((await notes.list(WS, CHATS[1])).map(note => note.id)).toEqual([ids[1][1]]);
        expect((await remove()).status).toBe(404);
        expect((await remove('gone')).status).toBe(404);
    }, 60_000);

    it('refuses the same questions', async () => {
        for (const [sideNote, over] of [
            [{ turnIndex: -1, anchor }], [{ anchor: { selectedText: ' x ' } }], [{}], [{ anchor: { selectedText: '😀' } }],
            [{ anchor }, { workspaceId: '' }], [{ anchor }, { workspaceId: 'a/b' }], [{ anchor }, { workspaceId: 'elsewhere' }], [{ anchor }, { chatId: 'none' }],
            [{ sideNoteId: 'x' }, { text: 'Hi', workspaceId: '..' }],
        ] as [object, object?][]) {await ask(sideNote, over);}
        for (const text of ['NO MODEL', 'NO ANSWER', 'EMPTY ANSWER']) {
            await ask({ anchor }, { text });
            await quick({ anchor }, { text });
            await quick({ image: PNG }, { text });
        }
    }, 60_000);

    it('answers without a chat alike', async () => {
        const history = Array.from({ length: 12 }, (_, at) => ({ question: at % 2 ? ` Q${at} ` : undefined, answer: at === 5 ? '  ' : `A${at}` }));
        const shown = await quick({ anchor, history }, { text: ' Why? ' });
        expect(shown.body.message.sideNote.question).toBe(' Why? ');
        expect(shown.asked[0].prompt).not.toContain('A0');
        await quick({ anchor }, { text: ' ' });
        const seen = await quick({ image: PNG, anchor: { contextBefore: 'x', contextAfter: 'y' } }, { text: 'What?' });
        expect(seen.body.message.sideNote.usedVision).toBe(true);
        expect(seen.asked[0].images).toEqual([{ displayName: 'region-0.png', bytes: 'iVBORw0KGgo=' }]);
        for (const image of ['nope', 'data:image/svg+xml;base64,aGk=', `data:image/png;base64,${'A'.repeat(15 * 1024 * 1024)}`]) {await quick({ image });}
        expect(fs.readdirSync(temp).filter(name => name.startsWith('coc-images-'))).toEqual([]);
    }, 60_000);

    it.each(['gpt-chosen', 'no-binding'])('asks the repo model %s', async model => {
        useModel(model);
        const { body, asked } = await ask({ anchor });
        expect(body.message.sideNote.model).toBe(model);
        expect(asked.map(({ model: used }) => used as string)).toEqual(model === 'no-binding' ? [model, 'gpt-6-luna'] : [model]);
        await quick({ anchor });
        await quick({ image: PNG });
    }, 60_000);

    it('does not bring back a note that is deleted while its follow-up is answered', async () => {
        const chat = CHATS[1];
        const { body } = await oneAnswer(front.url, 'sendMessage', { chatId: chat, workspaceId: WS, sideNote: { anchor } }) as { body: Loose };
        const id = body.message.id as string;
        const reply = oneAnswer(front.url, 'sendMessage', { chatId: chat, workspaceId: WS, text: 'GATE', sideNote: { sideNoteId: id } });
        await vi.waitFor(() => expect(fs.readFileSync(log, 'utf8')).toContain('GATE'), { timeout: 20_000 });
        await oneAnswer(front.url, 'deleteMessage', { chatId: chat, workspaceId: WS, messageId: id });
        fs.writeFileSync(`${log}.open`, '');
        expect(await reply).toMatchObject({ status: 404, body: { message: 'Side-note not found' }, byFront: true });
        expect((await notes.list(WS, chat)).some(note => note.id === id)).toBe(false);
    }, 60_000);
});
