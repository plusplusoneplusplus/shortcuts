/**
 * The `chats` target of EventService.Watch, which coc-server follows, is the
 * same directly and through Node, byte for byte and in the same order: the
 * first list, each change of a chat, chats that leave the list, and the list
 * again after a reconnect.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as path from 'path';
import type { JsonValue } from '@bufbuild/protobuf';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GLOBAL_WORKSPACE_ID, createRepoGroup } from '@plusplusoneplusplus/coc-native';
import { ChatService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { CHATS, addChat, ended, type Loose } from './front-chats';
import { expectLogged, loggedUpdates } from './answer-log';
import { openBoth, until, type Stream, type Transport } from './front-streams';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

/** Past the second in which changes gather, so the next one starts a new round. */
const nextRound = () => new Promise(resolve => setTimeout(resolve, 1_500));

describe.skipIf(why)('chat lists watched in the Rust front', () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    let project: string;
    const chats = () => createCocClient(ChatService, createCocTransport({ baseUrl: front.url }));
    const add = (id: string, workspaceId: string, chat: Loose) => addChat(store, id, workspaceId, chat);

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server', COC_SERVICE_OWNER_EVENT_SERVICE: 'server' });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        project = (await createRepoGroup(front.dataDir, store, { name: 'Watched', members: [] })).id;
        for (const [id, chat] of Object.entries(CHATS)) {
            await add(id, GLOBAL_WORKSPACE_ID, chat);
            await add(`p-${id}`, project, chat);
        }
    }, 180_000);
    afterAll(async () => {
        store?.close();
        await front?.close();
    });

    /** Without the heartbeats, whose times differ. */
    const events = (stream: Stream) => stream.sent.filter(message => !/"heartbeat":true|^0 5801$/.test(message));
    const synced = (stream: Stream, proto: boolean) => stream.sent.some(message => proto ? message.endsWith('5001') : message.includes('"synced":true'));

    async function open(transport: Transport, filter: JsonValue): Promise<Stream[]> {
        const streams = await openBoth(front.url, transport, { subscriptions: [{ id: 'l', chats: filter }] });
        // Both have the whole first list once neither sends more.
        await until('the first list', () => streams.every(s => events(s).length > 0 && synced(s, transport === 'proto')));
        expect(events(streams[0]), JSON.stringify(filter)).toEqual(events(streams[1]));
        return streams;
    }

    it('follows them itself', async () => {
        (await open('json', {})).forEach(s => s.close());
        expect(front.log()).toContain('first chat list followed here');
    });

    it('sends the same first list for every filter', async () => {
        const log: Record<string, string[]> = {};
        for (const filter of [
            {}, { includeDone: true }, { includeDone: true, includeArchived: true }, { pinnedOnly: true, includeArchived: true, includeDone: true }, { allProjects: true, includeDone: true },
            { projectId: project }, { projectId: project, states: ['CHAT_STATE_NEEDS_YOU', 'CHAT_STATE_FAILED'] }, { projectId: project, kinds: ['CHAT_KIND_THREAD'], includeDone: true }, { projectId: 'group-none' },
        ]) {
            const streams = await open('json', filter);
            log[JSON.stringify(filter).replaceAll(project, 'PROJECT')] = loggedUpdates(events(streams[0]), { [project]: 'PROJECT' });
            streams.forEach(s => s.close());
        }
        expectLogged(log);
    }, 60_000);

    it.each<Transport>(['json', 'proto', 'gzip', 'socket'])('sends the same changes in the same order, also after a reconnect (%s)', async transport => {
        const id = await add(`changing-${transport}`, project, ended);
        for (const round of ['first', 'reconnected']) {
            const streams = await open(transport, { projectId: project, includeDone: true });
            const [ours, node] = streams;
            const change = async (what: string, run: () => Promise<unknown>) => {
                await nextRound();
                const before = streams.map(s => events(s).length);
                await run();
                await until(`${round}: ${what}`, () => streams.every((s, i) => events(s).length > before[i]));
                await nextRound();
                expect(events(ours), `${round}: ${what}`).toEqual(events(node));
            };
            await change('a new title', () => chats().updateChat({ chat: { id, title: `Renamed ${round}` }, updateMask: { paths: ['title'] } }));
            await change('a pin', () => chats().updateChat({ chat: { id, pinned: round === 'first' }, updateMask: { paths: ['pinned'] } }));
            // An archived chat leaves this list; the title it gets meanwhile comes with it when it returns.
            const archive = (archived: boolean) => chats().updateChat({ chat: { id, archived }, updateMask: { paths: ['archived'] } });
            await change('a chat that leaves', () => archive(true));
            await chats().updateChat({ chat: { id, title: 'Unseen' }, updateMask: { paths: ['title'] } });
            await change('a chat that comes back', () => archive(false));
            if (transport === 'json') {expectLogged(loggedUpdates(events(ours).slice(events(ours).findIndex(m => m.includes('"synced"'))), { [project]: 'PROJECT' }));}
            streams.forEach(s => s.close());
        }
    }, 90_000);
});
