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
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { CHATS, addChat, at, ended, iso, mixed, numbers, type Loose } from './front-chats';
import { sameAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
/** With every switch on, coc-server has the task queues, and needs Node for no chat. */
const withQueue = process.env.COC_CONFORMANCE_OWNERS === 'all';

interface ChatList { chats?: (Loose & { id: string; state?: string })[]; nextPageToken?: string }

describe.skipIf(why !== undefined)(`Rust front chat lists${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    /** A project with resolve marks and a project chat, and one with neither. */
    let project: string;
    let plain: string;

    const add = (id: string, workspaceId: string, chat: Loose) => addChat(store, id, workspaceId, chat);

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
        front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server', COC_SERVICE_OWNER_CHAT_SERVICE: 'server',
            // Without the queue there are lists it cannot build.
            ...(withQueue ? {} : { COC_STORE_OWNER_QUEUE: 'node' }),
        });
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

    it('reads a chat by its own id, and the rest only with the task queues', async () => {
        await get({ id: 'main' });
        expect((await get({ id: 'in-repo' })).chat).toMatchObject({ repoId: 'ws-repo' });
        for (const request of [{}, { id: 'none' }, { id: 'queue_bare' }, { id: 'bare', includeQueueTask: true }]) {await get(request, withQueue);}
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

    // The project feed needs the task queues (#2815): with every switch on,
    // coc-server builds it the same as Node; with only the chat database, Node does.
    it('builds the project feed only with the task queues, and leaves it to Node otherwise', async () => {
        await list({ projectId: project, projectFeed: {} }, withQueue);
    });

    it('lists the same when chats are put together at random', async () => {
        const next = numbers(7);
        const values = Object.values(CHATS);
        const marks: Record<string, { resolved: boolean; at: string }> = {};
        for (let chat = 0; chat < 600; chat++) {
            const id = await add(`random-${chat}`, plain, mixed(next, values));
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
