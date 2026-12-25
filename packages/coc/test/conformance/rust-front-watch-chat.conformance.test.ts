/**
 * A chat's activity on EventService.Watch, followed by coc-server when it also
 * owns the chat database, must send what Node sends, byte for byte and in the
 * same order: the snapshot, a running turn's events, its end, and the same
 * again after a reconnect.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import type { JsonValue } from '@bufbuild/protobuf';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GLOBAL_WORKSPACE_ID } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { CHATS, addChat, iso } from './front-chats';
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
            ...(process.env.COC_CONFORMANCE_OWNERS === 'all' ? {} : { COC_STORE_OWNER_QUEUE: 'node' }),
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
        const ended = Object.entries(CHATS).filter(([, chat]) => !['running', 'queued'].includes(String(chat.status ?? 'completed'))).map(([id]) => id);
        expect(ended.length).toBeGreaterThan(10);
        await Promise.all([...ended, 'nowhere'].flatMap(chatId => [{ chatId }, { chatId, workspaceId: GLOBAL_WORKSPACE_ID }, { chatId, workspaceId: 'other' }]).map(async chat => {
            const streams = await openBoth(front.url, 'json', request(chat));
            await Promise.all(streams.map(s => s.ended));
            expect(events(streams[0]), JSON.stringify(chat)).toEqual(events(streams[1]));
        }));
        expect(front.log()).toContain('first chat activity followed here');
    }, 60_000);

    it('sends the same for stored chats that have not ended', async () => {
        for (const [chatId, chat] of Object.entries(CHATS)) {
            if (['running', 'queued'].includes(String(chat.status))) {(await open('json', { chatId })).forEach(s => s.close());}
        }
    }, 60_000);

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
