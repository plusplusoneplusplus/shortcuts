/**
 * A chat's activity on EventService.Watch, which coc-server follows, is the
 * same directly and through Node, byte for byte and in the same order: the
 * snapshot, a running turn's events, its end, and the same again after a
 * reconnect. What it holds is kept in the snapshots.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { fromJson, type JsonValue } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GLOBAL_WORKSPACE_ID } from '@plusplusoneplusplus/coc-native';
import { SettingScopeKind, SettingService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createBotControlMetadata } from '../../src/server/messaging/bot-control-metadata';
import { CHATS, addChat, at, ended, iso, reply, type Loose } from './front-chats';
import { expectLogged, loggedUpdates } from './answer-log';
import { openBoth, overHttp, until, type Stream, type Transport } from './front-streams';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
/** One event of every kind, with what a client gets for it. */
const golden = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../coc-native/rust/server/tests/fixtures/chat-activity.json'), 'utf-8')) as { event: { type: string }; sent: unknown[] }[];
const HEARTBEAT = /"heartbeat":true|^0 5801$/;

describe.skipIf(why)('a chat watched in the Rust front', () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    let control: string;

    beforeAll(async () => {
        control = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-turns-')), 'port');
        front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server', COC_SERVICE_OWNER_EVENT_SERVICE: 'server', COC_TURN_OWNER_CODEX: 'server', COC_TURN_CONTROL: control,
            // Its queue runs a turn only with the agents' tools beside it.
            COC_STORE_OWNER_AGENT_TOOLS: 'server',
            NODE_OPTIONS: `--import=${pathToFileURL(path.join(__dirname, 'turn-control.mjs')).href}`,
        });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        for (const [id, chat] of Object.entries(CHATS)) {await addChat(store, id, GLOBAL_WORKSPACE_ID, chat);}
        await until('the turn control', () => fs.existsSync(control) && fs.readFileSync(control, 'utf-8') !== '');
    }, 180_000);
    afterAll(async () => {
        store?.close();
        await front?.close();
        fs.rmSync(path.dirname(control), { recursive: true, force: true });
    });

    async function turn(...steps: unknown[][]): Promise<void> {
        const res = await fetch(`http://127.0.0.1:${fs.readFileSync(control, 'utf-8')}`, { method: 'POST', body: JSON.stringify(steps) });
        expect(res.status, await res.text()).toBe(200);
    }
    const events = (stream: Stream) => stream.sent.filter(message => !HEARTBEAT.test(message));
    const request = (chat: JsonValue) => ({ subscriptions: [{ id: 'c', chat: { activity: true, ...chat as object } }] });
    const running = (id: string, over = {}) => addChat(store, id, GLOBAL_WORKSPACE_ID, { status: 'running', ...over });
    const ready = (transport: Transport) => (s: Stream) => events(s).some(message => transport === 'proto' ? message.includes(Buffer.from('heartbeat').toString('hex')) : message.includes('"kind":"heartbeat"'));
    async function open(transport: Transport, chat: JsonValue): Promise<Stream[]> {
        const streams = await openBoth(front.url, transport, request(chat));
        await until('both to follow the turn', () => streams.every(ready(transport)));
        expect(events(streams[0])).toEqual(events(streams[1]));
        return streams;
    }
    async function same(streams: Stream[], what: string, count: number) {
        await until(what, () => streams.every(s => events(s).length >= count));
        expect(events(streams[0]), what).toEqual(events(streams[1]));
    }

    it('sends the same for every stored chat that has ended, and for one that is not there', async () => {
        const done = Object.entries(CHATS).filter(([, chat]) => !['running', 'queued'].includes(String(chat.status ?? 'completed'))).map(([id]) => id);
        expect(done.length).toBeGreaterThan(10);
        const log = new Map<string, string[]>();
        await Promise.all([...done, 'nowhere'].flatMap(chatId => [{ chatId }, { chatId, workspaceId: GLOBAL_WORKSPACE_ID }, { chatId, workspaceId: 'other' }]).map(async chat => {
            const streams = await openBoth(front.url, 'json', request(chat));
            await Promise.all(streams.map(s => s.ended));
            expect(events(streams[0]), JSON.stringify(chat)).toEqual(events(streams[1]));
            if (!('workspaceId' in chat)) {log.set(chat.chatId, loggedUpdates(events(streams[0])));}
        }));
        expectLogged(Object.fromEntries([...log].sort(([a], [b]) => a < b ? -1 : 1)));
        expect(front.log()).toContain('first chat activity followed here');
    }, 60_000);

    it('sends the same for stored chats that have not ended', async () => {
        const log: Record<string, string[]> = {};
        for (const [chatId, chat] of Object.entries(CHATS)) {
            if (!['running', 'queued'].includes(String(chat.status))) {continue;}
            const streams = await open('json', { chatId });
            log[chatId] = loggedUpdates(events(streams[0]));
            streams.forEach(s => s.close());
        }
        expectLogged(log);
    }, 60_000);

    /** What a chat's activity starts with, directly and through Node. */
    async function snapshots(chatId: string): Promise<Loose[]> {
        const runs = (await store.getProcess(chatId))?.status === 'running';
        const streams = runs ? await open('json', { chatId }) : await openBoth(front.url, 'json', request({ chatId }));
        if (!runs) {await Promise.all(streams.map(s => s.ended));}
        expect(events(streams[0])).toEqual(events(streams[1]));
        streams.forEach(s => s.close());
        return events(streams[0]).flatMap(m => (JSON.parse(m.slice(2)) as { activity?: { kind: string; data: Loose } }).activity ?? []).filter(a => a.kind === 'conversation-snapshot').map(a => a.data);
    }

    it('starts with the last turns of a long chat and who answers the running one', async () => {
        const turns = Array.from({ length: 169 }, (_, i) => i % 2
            ? { role: 'user', content: `Ask ${i}`, timeline: [], provider: i < 100 ? 'claude' : 'codex' }
            : reply({ content: `Reply ${i}`, provider: i < 100 ? 'claude' : 'codex' }));
        const session = { provider: 'codex', sessionId: 's', segmentId: 'seg-2', firstTurnIndex: 101, boundAt: iso(101) };
        const tokens = { tokenLimit: 1000, currentTokens: 500, systemTokens: 10, toolDefinitionsTokens: 20, conversationTokens: 30 };
        const id = await running('long-running', { conversationTurns: turns, activeProviderSession: session, ...tokens });
        const [snapshot] = await snapshots(id);
        const shown = snapshot.turns as { turnIndex: number }[];
        expect(shown.at(-1)!.turnIndex).toBe(169);
        expect(shown.length).toBeLessThan(170);
        expect(snapshot).toMatchObject({
            totalTurns: 170, hasMore: true, oldestTurnIndex: shown[0].turnIndex,
            activeProviderSession: { provider: 'codex', segmentId: 'seg-2' },
            sessionTokenLimit: 1000, sessionCurrentTokens: 500, sessionSystemTokens: 10, sessionToolTokens: 20, sessionConversationTokens: 30,
        });
        // The last turn is a finished reply, so nothing runs yet; the next question's turn does.
        expect(snapshot).not.toHaveProperty('runningTurn');
        await store.appendConversationTurn(id, turnIndex => ({ role: 'user', content: 'More', timeline: [], timestamp: at(200), turnIndex }));
        expect((await snapshots(id))[0]).toMatchObject({ totalTurns: 171, runningTurn: { turnIndex: 171, provider: 'codex', segmentId: 'seg-2' } });
    }, 60_000);

    it('sends a tool result of megabytes whole', async () => {
        const result = 'x'.repeat(4 * 1024 * 1024);
        const toolCall = { id: 'big', name: 'bash', status: 'completed', startTime: at(2), endTime: at(3), args: {}, result };
        const id = await addChat(store, 'big-result', GLOBAL_WORKSPACE_ID, { ...ended, conversationTurns: [reply({ toolCalls: [toolCall], timeline: [] })] });
        const [snapshot] = await snapshots(id);
        const [, answer] = snapshot.turns as { toolCalls: { result: string }[] }[];
        expect(answer.toolCalls[0].result === result).toBe(true);
    }, 60_000);

    it('says which chat app controls a chat only while that is switched on, and nothing private', async () => {
        const bot = (source: 'teams' | 'whatsapp', over = {}) => ({ metadata: { botControl: { ...createBotControlMetadata(source), ...over } } });
        const label = (source: 'teams' | 'whatsapp') => ({ state: 'active', source, controllerLabel: createBotControlMetadata(source).controllerLabel });
        const wanted: [string, Loose, unknown][] = [
            ['by-teams', bot('teams'), label('teams')], ['by-whatsapp', bot('whatsapp'), label('whatsapp')],
            ['with-link', bot('teams', { externalThreadUrl: 'https://teams.microsoft.com/l/message/a/b?token=private-value' }), label('teams')],
            ['forged', bot('teams', { controllerLabel: 'private-value' }), null], ['odd', { metadata: { botControl: 'private-value' } }, null], ['nobody', {}, null],
        ];
        for (const [id, chat] of wanted) {await addChat(store, id, GLOBAL_WORKSPACE_ID, { ...ended, ...chat });}
        await store.forkProcess('by-teams', 'forked');
        const settings = createCocClient(SettingService, createCocTransport({ baseUrl: front.url }));
        const set = (on: boolean) => settings.updateSettings({ scope: { kind: SettingScopeKind.SERVER }, values: { 'features.botManagedConversations': fromJson(ValueSchema, on) } });
        await set(true);
        for (const [id, , control] of [...wanted, ['forked', {}, null] as const]) {
            const sent = await snapshots(id);
            expect(sent, id).toMatchObject([{ botControl: control }]);
            expect(JSON.stringify(sent), id).not.toMatch(/controllerKey|externalThreadUrl|private-value/);
        }
        await running('warm-bot', bot('teams'));
        const warm = await openBoth(front.url, 'json', request({ chatId: 'warm-bot', warmOnly: true }));
        await until('the warm state', () => warm.every(s => s.sent.some(m => m.includes('"warm_status"'))));
        expect(warm[0].sent.join()).not.toMatch(/botControl|conversation-snapshot/);
        warm.forEach(s => s.close());
        await set(false);
        for (const [id] of wanted) {expect((await snapshots(id))[0], id).not.toHaveProperty('botControl');}
    }, 90_000);

    it('sends the same warm state, also for a chat that has ended', async () => {
        const chatId = await running('warm', { status: 'completed', endTime: iso(5) });
        for (const chat of [{ chatId }, { chatId, warmProvider: 'codex' }, { chatId, warmProvider: 'unknown' }]) {
            const streams = await open('json', { ...chat, warmOnly: true });
            const provider = 'warmProvider' in chat && chat.warmProvider === 'codex' ? 'codex' : 'copilot';
            await turn(['event', chatId, { type: 'chunk', content: 'not sent' }], ['event', chatId, { type: 'warm-status', warmStatus: 'active', provider: 'claude' }],
                ['event', chatId, { type: 'warm-status', warmStatus: 'warm', provider }]);
            await same(streams, 'the warm state', 3);
            expect(events(streams[0])).toHaveLength(3);
            streams.forEach(s => s.close());
        }
    });

    it.each<Transport>(['json', 'proto', 'gzip', 'socket'])('sends the same turn in the same order, also after a reconnect (%s)', async transport => {
        const id = await running(`turn-${transport}`);
        await turn(['start', id]);
        for (const round of ['first', 'reconnected']) {
            const streams = await open(transport, { chatId: id });
            const opened = events(streams[0]).length;
            const provided = golden.filter(({ event }) => event.type !== 'complete');
            await turn(['say', id, `${round} é`], ...provided.map(({ event }) => ['event', id, event]), ['say', id, ' more']);
            await same(streams, `${round}: the turn's events`, opened + 2 + provided.reduce((sum, e) => sum + e.sent.length, 0));
            if (round === 'first') {
                streams.forEach(s => s.close());
                continue;
            }
            await turn(['finish', id, 'completed']);
            await Promise.all(transport === 'socket' ? [] : streams.map(s => s.ended));
            await same(streams, 'the end of the turn', events(streams[1]).length);
        }
        const after = await openBoth(front.url, 'json', request({ chatId: id }));
        await Promise.all(after.map(s => s.ended));
        expect(events(after[0])).toEqual(events(after[1]));
        expect(after[0].sent.join()).toContain('first é morereconnected é more');
    }, 60_000);

    it('sends the same for a turn coc-server writes itself, followed from its live turn', async () => {
        const id = await running('written');
        await turn(['codex', id, 'please wait']);
        const streams = await open('json', { chatId: id });
        const opened = events(streams[0]).length;
        await turn(['event', id, { type: 'suggestions', suggestions: ['next'], turnIndex: 1 }], ['steer', id, 'go left']);
        // The suggestions, the reply's text and its closing empty chunk.
        await same(streams, "the written turn's events", opened + 3);
        expect(events(streams[0]).join()).toContain('steered: go left');
        await turn(['finish', id, 'completed']);
        await Promise.all(streams.map(s => s.ended));
        await same(streams, 'the end of the written turn', events(streams[1]).length);
        expect(front.log()).not.toContain('could not write');
    }, 60_000);

    it('neither repeats nor loses text for a client that comes while the reply streams', async () => {
        const id = await running('busy');
        await turn(['start', id]);
        const words = Array.from({ length: 400 }, (_, i) => `w${i} `);
        const talk = (async () => {
            for (let i = 0; i < words.length; i += 4) {await turn(...words.slice(i, i + 4).map(word => ['say', id, word]));}
            await turn(['finish', id, 'completed']);
        })();
        const readers: Promise<string>[] = [];
        for (let i = 0; i < 25; i++) {
            readers.push((async () => {
                const stream = await overHttp(front.url, 'json', request({ chatId: id }), false);
                await stream.ended;
                const activities = events(stream).flatMap(m => (JSON.parse(m.slice(2)) as { activity?: { kind: string; data: Record<string, unknown> } }).activity ?? []);
                expect(activities.at(-1)?.kind).toBe('done');
                const turns = activities[0].data.turns as { role: string; content: string }[];
                const stored = turns.at(-1)!.role === 'assistant' ? turns.at(-1)!.content : '';
                return stored + activities.filter(a => a.kind === 'chunk').map(a => a.data.content).join('');
            })());
            await new Promise(resolve => setTimeout(resolve, 15));
        }
        await talk;
        for (const text of await Promise.all(readers)) {expect(text).toBe(words.join(''));}
    }, 60_000);
});
