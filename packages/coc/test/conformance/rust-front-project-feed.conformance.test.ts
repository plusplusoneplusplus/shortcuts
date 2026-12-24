/**
 * A project's chats and its repos' in one list (`ListChats` with
 * `project_feed`), answered by coc-server while it owns the task queues: the
 * same as Node's answer. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRepoGroup, mutateRepoGroup } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { CHATS, addChat, ended, iso, type Loose } from './front-chats';
import { sameAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const [FIRST, SECOND] = ['ws-first', 'ws-second'];

interface FeedRow { ownerId: string; queueTaskId?: string; item: Loose }
interface Feed { running?: FeedRow[]; queued?: FeedRow[]; history?: FeedRow[]; sources: Loose[]; snippets?: Loose[]; counts: Loose; hasMore?: boolean }

describe.skipIf(why !== undefined)(`Rust front project feed${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    let root: string;
    let project: string;

    async function call(service: string, method: string, request: object): Promise<Loose> {
        const answer = await fetch(`${front.url}/rpc/coc.v1.${service}/${method}`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request),
        });
        const body = await answer.json() as Loose;
        expect(answer.status, JSON.stringify(body)).toBe(200);
        return body;
    }

    const ask = (projectFeed: object, over: object = {}) =>
        sameAnswer<{ projectFeed: Feed; nextPageToken?: string; message?: string }>(front.url, 'listChats', { projectId: project, projectFeed, ...over });
    const feed = async (projectFeed: object, over: object = {}) => (await ask(projectFeed, over)).projectFeed;
    const ids = (rows: FeedRow[] = []) => rows.map(row => row.item.processId ?? row.item.id);

    async function addTask(repoId: string, task: object): Promise<string> {
        const { chat } = await call('ChatService', 'CreateChat', { task: { repoId, workingDirectory: path.join(root, repoId), ...task } });
        return (chat as { id: string }).id;
    }

    beforeAll(async () => {
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-project-feed-')));
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_QUEUE: 'server', COC_SERVICE_OWNER_CHAT_SERVICE: 'server' });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        for (const id of [FIRST, SECOND]) {
            fs.mkdirSync(path.join(root, id));
            await call('ProjectService', 'CreateRepo', { id, rootPath: path.join(root, id), name: `Repo ${id}` });
        }
        project = (await createRepoGroup(front.dataDir, store, { name: 'Feed', members: [FIRST, SECOND] })).id;
        await mutateRepoGroup(front.dataDir, project, file => ({ ...file, members: [...file.members, 'ws-gone'] }));
        for (const [id, chat] of Object.entries(CHATS)) {
            await addChat(store, `p-${id}`, project, chat);
            await addChat(store, `f-${id}`, FIRST, chat);
        }
        await addChat(store, 'child', SECOND, { ...ended, parentProcessId: 'p-finished', conversationTurns: [{ role: 'assistant', content: 'A purple elephant', timeline: [] }] });
        await addChat(store, 'grouped', SECOND, { ...ended, metadata: { taskGroup: { groupId: 'g', groupType: 'ralph', role: 'worker', workspaceId: SECOND }, ralph: { sessionId: 'r', phase: 'executing' }, planFilePath: 'a.md', workItemId: 'w' } });
        await addChat(store, 'half-grouped', SECOND, { ...ended, type: 'run-script', metadata: { taskGroup: { groupId: ' ' } } });
        const { folder } = await call('ProjectService', 'CreateChatFolder', { scopeId: SECOND, folder: { name: 'Filed' } });
        await call('ChatService', 'UpdateChat', { chat: { id: 'child', folderId: (folder as { id: string }).id }, updateMask: 'folderId' });
        store.markSeen('p-finished', iso(60));
        store.markSeen('child', iso(60));

        // One chat runs; in the paused repo two wait, one of them a follow-up.
        const beat = path.join(root, 'started');
        await addTask(FIRST, { type: 'run-script', displayName: 'Runs', payload: { kind: 'run-script', script: `node -e "require('fs').writeFileSync(process.argv[1], ''); setTimeout(() => {}, 600000)" "${beat}"` } });
        await call('ChatService', 'UpdateQueue', { repoId: SECOND, controls: { paused: true }, updateMask: 'paused' });
        await addTask(SECOND, { type: 'chat', displayName: 'Waits', payload: { kind: 'chat', mode: 'ask', prompt: 'Find the purple hat' } });
        await call('ChatService', 'SendMessage', { chatId: 'grouped', text: 'Go on' });
        await call('ChatService', 'UpdateQueue', { repoId: SECOND, addPauseMarker: { afterIndex: 0 } });
        await vi.waitFor(() => expect(fs.existsSync(beat)).toBe(true), { timeout: 60_000, interval: 100 });
    }, 180_000);
    afterAll(async () => {
        store?.close();
        await front?.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('lists the same chats of a project and its repos', async () => {
        const all = await feed({}, { pageSize: 100 });
        expect(all.sources.map(source => source.repoId)).toEqual([project, FIRST, SECOND, 'ws-gone']);
        expect(all.sources[3]).toMatchObject({ stale: true });
        expect(all.queued?.filter(row => row.ownerId === SECOND && row.queueTaskId)).toHaveLength(2);
        expect(all.running?.some(row => row.queueTaskId)).toBe(true);
        expect(all.history?.find(row => row.item.id === 'child')?.item).toMatchObject({ parentOwnerWorkspaceId: project, groupWorkspaceId: project, folderName: 'Filed', seenAt: iso(60) });
        // Its follow-up waits, so it isn't listed as finished too.
        expect(ids(all.history)).not.toContain('grouped');
        expect(ids(all.queued)).toContain('grouped');
    }, 60_000);

    it.each<[string, object]>([
        ['one repo', { owners: [SECOND] }], ['the project itself', { owners: ['PROJECT'] }], ['two repos', { owners: [FIRST, SECOND] }],
        ['running', { statuses: ['running'] }], ['queued', { statuses: ['queued'] }], ['finished', { statuses: ['completed', 'failed'] }], ['cancelled', { statuses: ['cancelled'], archived: 'include' }],
        ['archived', { archived: 'only' }], ['with archived', { archived: 'include' }], ['scripts', { type: 'run-script' }], ['chats', { type: 'chat' }],
        ['a word', { query: ' purple ' }], ['a word of a title', { query: 'Generated' }], ['a word nobody said', { query: 'zebra' }], ['only signs', { query: '"*(' }],
        ['a word in one repo', { query: 'purple', owners: [SECOND], statuses: ['completed'] }],
    ])('filters the same: %s', async (_, query) => {
        const { owners } = query as { owners?: string[] };
        await feed({ ...query, ...(owners && { owners: owners.map(owner => owner === 'PROJECT' ? project : owner) }) }, { pageSize: 100 });
    }, 60_000);

    it('finds a chat by what was said in it, and a waiting one by its prompt', async () => {
        const found = await feed({ query: 'purple' });
        expect(ids(found.history)).toContain('child');
        expect(found.snippets).toMatchObject([{ ownerId: SECOND, chatId: 'child' }]);
        expect(found.queued).toHaveLength(1);
    });

    it.each([{}, { query: 'Prompt' }])('pages the same: %o', async query => {
        const whole = await feed(query, { pageSize: 100 });
        const paged: unknown[] = [];
        for (let pageToken: string | undefined = ''; pageToken !== undefined;) {
            const page = await ask(query, { pageSize: 5, pageToken });
            paged.push(...ids(page.projectFeed.history));
            pageToken = page.nextPageToken || undefined;
        }
        expect(paged).toEqual(ids(whole.history));
    }, 60_000);

    it('refuses the same requests with the same words', async () => {
        for (const [request, message] of [
            [{ projectId: ' ', projectFeed: {} }, 'project_id is required'], [{ projectId: 'group-none', projectFeed: {} }, 'Project not found'],
            [{ projectId: FIRST, projectFeed: {} }, 'Project not found'], [{ projectFeed: { owners: ['nobody'] } }, ''], [{ projectFeed: { statuses: ['odd'] } }, ''],
            [{ projectFeed: { archived: 'odd' } }, ''], [{ projectFeed: {}, pageToken: 'odd' }, 'cursor'], [{ projectFeed: {}, pageSize: 100_000 }, ''], [{ projectFeed: {}, pageSize: -1 }, ''],
        ] as [object, string][]) {
            const { message: said } = await ask({}, request);
            if (message) {expect(said).toContain(message);}
        }
    });

    it('refuses the next page of a list that changed', async () => {
        const { nextPageToken } = await ask({}, { pageSize: 5 });
        await addChat(store, 'newer', FIRST, ended);
        expect((await ask({}, { pageSize: 5, pageToken: nextPageToken })).message).toContain('reload');
    });
});
