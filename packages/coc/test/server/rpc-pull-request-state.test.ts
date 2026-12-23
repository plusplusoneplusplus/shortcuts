/**
 * PullRequestService state kept on this server: chat bindings, review progress
 * and recently opened pull requests, end to end over Connect with the real
 * actions and an in-memory SQLite process store. Storage is keyed by the
 * repo's canonical origin, so clones of one remote share it.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    PullRequestService, RecentPullRequestSchema, ReviewProgressSchema, createCocClient, createCocTransport,
} from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-shared';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerPullRequestService } from '../../src/server/rpc/pull-request-service';
import { createPullRequestActions } from '../../src/server/repos/pr-routes';

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>()),
    ProviderFactory: {
        detectProviderType: vi.fn().mockReturnValue('github'),
        createPullRequestsService: vi.fn(),
    },
}));
vi.mock('../../src/server/repos/tree-service', () => ({
    RepoTreeService: vi.fn().mockImplementation(function () {
        return { resolveRepo: vi.fn() };
    }),
}));
vi.mock('../../src/server/providers/providers-config', () => ({
    readProvidersConfig: vi.fn().mockResolvedValue({ providers: {} }),
}));
import { RepoTreeService } from '../../src/server/repos/tree-service';

/** Repos `a` and `a-clone` are clones of one remote; `b` is another. */
const REMOTES: Record<string, string> = {
    a: 'https://github.com/org/app.git',
    'a-clone': 'git@github.com:org/app.git',
    b: 'https://github.com/org/other.git',
};
const ORIGIN_A = resolveCanonicalOriginId({ remoteUrl: REMOTES.a, workspaceId: 'a' });

let tmpDir: string;
let store: SqliteProcessStore;
let server: http.Server;
let baseUrl: string;

beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-pr-state-'));
    (RepoTreeService as ReturnType<typeof vi.fn>).mockImplementation(function () {
        return {
            resolveRepo: vi.fn().mockImplementation(async (id: string) => REMOTES[id]
                ? { id, name: id, localPath: path.join(tmpDir, id), headSha: 'abc', clonedAt: '', remoteUrl: REMOTES[id] }
                : undefined),
            // Pull request state reads only the registered record (no git).
            resolveRepoRecord: vi.fn().mockImplementation(async (id: string) => REMOTES[id]
                ? { id, localPath: path.join(tmpDir, id), remoteUrl: REMOTES[id] }
                : undefined),
        };
    });
    store = new SqliteProcessStore({ dbPath: ':memory:' });
    const actions = createPullRequestActions(tmpDir, undefined, store);
    const handle = createRpcHandler(router => registerPullRequestService(router, { actions }));
    server = http.createServer((req, res) => { if (!handle(req, res)) { res.writeHead(404); res.end(); } });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

const client = () => createCocClient(PullRequestService, createCocTransport({ baseUrl }));

async function codeOf(run: () => Promise<unknown>): Promise<Code | undefined> {
    try {
        await run();
        return undefined;
    } catch (error) {
        return ConnectError.from(error).code;
    }
}

const add = (number: number, title: string, url = '') => ({ case: 'add' as const, value: create(RecentPullRequestSchema, { number, title, url }) });

describe('recently opened pull requests', () => {
    it('records, dedupes newest first, keeps ten and removes', async () => {
        for (let i = 1; i <= 12; i++) {await client().updateRecentPullRequests({ repoId: 'a', change: add(i, `PR ${i}`) });}
        await client().updateRecentPullRequests({ repoId: 'a', change: add(5, '  Five again  ', 'https://github.com/org/app/pull/5?x=1#files') });

        const { pullRequests } = await client().listRecentPullRequests({ repoId: 'a' });
        expect(pullRequests.map(p => p.number)).toEqual([5, 12, 11, 10, 9, 8, 7, 6, 4, 3]);
        expect(pullRequests[0]).toMatchObject({ title: 'Five again', url: 'https://github.com/org/app/pull/5', repoId: 'a' });
        expect(pullRequests[0].openedAt).toBeDefined();

        const removed = await client().updateRecentPullRequests({ repoId: 'a', change: { case: 'remove', value: 5 } });
        expect(removed.pullRequests.map(p => p.number)).not.toContain(5);
    });

    it('shares one list across clones of a remote and isolates other remotes', async () => {
        await client().updateRecentPullRequests({ repoId: 'a', change: add(1, 'From a') });
        await client().updateRecentPullRequests({ repoId: 'b', change: add(2, 'From b') });
        expect((await client().listRecentPullRequests({ repoId: 'a-clone' })).pullRequests.map(p => p.title)).toEqual(['From a']);
        expect((await client().listRecentPullRequests({ repoId: 'b' })).pullRequests.map(p => p.title)).toEqual(['From b']);
    });

    it('rejects bad entries without storing them', async () => {
        expect(await codeOf(() => client().updateRecentPullRequests({ repoId: 'a', change: add(1, '') }))).toBe(Code.InvalidArgument);
        expect(await codeOf(() => client().updateRecentPullRequests({ repoId: 'a', change: add(1, 'x', 'https://u:secret@github.com/org/app/pull/1') })))
            .toBe(Code.InvalidArgument);
        expect(await codeOf(() => client().updateRecentPullRequests({ repoId: 'a', change: { case: 'remove', value: 0 } }))).toBe(Code.InvalidArgument);
        expect(await codeOf(() => client().updateRecentPullRequests({ repoId: 'a' }))).toBe(Code.InvalidArgument);
        expect((await client().listRecentPullRequests({ repoId: 'a' })).pullRequests).toEqual([]);
    });

    it('answers NotFound for an unknown repo', async () => {
        expect(await codeOf(() => client().listRecentPullRequests({ repoId: 'nope' }))).toBe(Code.NotFound);
    });
});

describe('review progress', () => {
    const progress = (repoId: string, headSha: string, reviewedFiles: string[]) =>
        create(ReviewProgressSchema, { repoId, number: 7, headSha, reviewedFiles, visitedFiles: ['x.ts', 'x.ts'], lastSelectedFile: 'x.ts' });

    it('round-trips at one head and resets when the head moves', async () => {
        expect((await client().getReviewProgress({ repoId: 'a', number: 7, headSha: 'h1' })).progress).toMatchObject({ reviewedFiles: [], lastSelectedFile: '' });
        const { progress: saved } = await client().updateReviewProgress({ progress: progress('a', 'h1', ['x.ts']) });
        expect(saved).toMatchObject({ number: 7, headSha: 'h1', reviewedFiles: ['x.ts'], visitedFiles: ['x.ts'], lastSelectedFile: 'x.ts' });
        expect(saved?.updatedAt).toBeDefined();
        expect((await client().getReviewProgress({ repoId: 'a-clone', number: 7, headSha: 'h1' })).progress).toMatchObject({ reviewedFiles: ['x.ts'] });
        expect((await client().getReviewProgress({ repoId: 'a', number: 7, headSha: 'h2' })).progress).toMatchObject({ reviewedFiles: [] });
        expect((await client().getReviewProgress({ repoId: 'b', number: 7, headSha: 'h1' })).progress).toMatchObject({ reviewedFiles: [] });
    });

    it('requires a head sha and a pull request number', async () => {
        expect(await codeOf(() => client().getReviewProgress({ repoId: 'a', number: 7 }))).toBe(Code.InvalidArgument);
        expect(await codeOf(() => client().updateReviewProgress({ progress: progress('a', '', []) }))).toBe(Code.InvalidArgument);
        expect(await codeOf(() => client().getReviewProgress({ repoId: 'a', number: 0, headSha: 'h' }))).toBe(Code.InvalidArgument);
        expect(await codeOf(() => client().updateReviewProgress({}))).toBe(Code.InvalidArgument);
    });
});

describe('chat bindings', () => {
    it('binds, filters by chat or number, shares across clones and unbinds', async () => {
        await client().updatePullRequestChat({ repoId: 'a', number: 1, chatId: 'chat-1' });
        await client().updatePullRequestChat({ repoId: 'a-clone', number: 2, chatId: 'chat-2' });
        await client().updatePullRequestChat({ repoId: 'b', number: 1, chatId: 'chat-b' });

        const all = await client().listPullRequestChats({ repoId: 'a' });
        expect(all.chats.map(c => [c.number, c.chatId]).sort()).toEqual([[1, 'chat-1'], [2, 'chat-2']]);
        expect(all.chats[0].createdAt).toBeDefined();
        expect((await client().listPullRequestChats({ repoId: 'a', chatId: 'chat-2' })).chats.map(c => c.number)).toEqual([2]);
        expect((await client().listPullRequestChats({ repoId: 'a', number: 1 })).chats.map(c => c.chatId)).toEqual(['chat-1']);

        await client().updatePullRequestChat({ repoId: 'a', number: 1, chatId: '' });
        expect((await client().listPullRequestChats({ repoId: 'a', number: 1 })).chats).toEqual([]);
        expect((await client().listPullRequestChats({ repoId: 'b' })).chats.map(c => c.chatId)).toEqual(['chat-b']);
    });

    it('stores the bare task id when given the queue chat id CreateChat answers', async () => {
        await client().updatePullRequestChat({ repoId: 'a', number: 7, chatId: 'queue_task-7' });
        expect((await client().listPullRequestChats({ repoId: 'a', number: 7 })).chats.map(c => c.chatId)).toEqual(['task-7']);
        expect((await client().listPullRequestChats({ repoId: 'a', chatId: 'queue_task-7' })).chats.map(c => c.number)).toEqual([7]);
        expect((await client().listPullRequestChats({ repoId: 'a', chatId: 'task-7' })).chats.map(c => c.number)).toEqual([7]);
    });

    it('moves a pre-origin workspace row to the origin on first read', async () => {
        await store.registerWorkspace({ id: 'a', name: 'app', rootPath: path.join(tmpDir, 'a'), remoteUrl: REMOTES.a });
        store.getDatabase().prepare('INSERT INTO pull_request_chat_bindings (workspace_id, pr_id, task_id, created_at) VALUES (?, ?, ?, ?)')
            .run('a', '9', 'legacy-chat', '2026-01-01T00:00:00.000Z');
        expect((await client().listPullRequestChats({ repoId: 'a', number: 9 })).chats.map(c => c.chatId)).toEqual(['legacy-chat']);
        expect(store.getDatabase().prepare('SELECT workspace_id FROM pull_request_chat_bindings WHERE pr_id = ?').all('9'))
            .toEqual([{ workspace_id: ORIGIN_A }]);
    });

    it('archive_bound_chat needs a bound chat and no chat_id', async () => {
        expect(await codeOf(() => client().updatePullRequestChat({ repoId: 'a', number: 3, archiveBoundChat: true }))).toBe(Code.NotFound);
        expect(await codeOf(() => client().updatePullRequestChat({ repoId: 'a', number: 3, chatId: 'c', archiveBoundChat: true })))
            .toBe(Code.InvalidArgument);
    });

    it('archives the bound chat as is, clears only that repo binding and allows a rebind', async () => {
        for (const id of ['chat-a', 'chat-b']) {
            await store.addProcess({
                id, type: 'chat', status: 'completed', startTime: new Date(), promptPreview: 'old', fullPrompt: 'old',
                conversationTurns: [
                    { role: 'user', content: 'old user turn', timestamp: new Date(), turnIndex: 0, timeline: [] },
                    { role: 'assistant', content: 'old assistant turn', timestamp: new Date(), turnIndex: 1, timeline: [] },
                ],
            });
        }
        await client().updatePullRequestChat({ repoId: 'a', number: 5, chatId: 'chat-a' });
        await client().updatePullRequestChat({ repoId: 'b', number: 5, chatId: 'chat-b' });

        expect(await client().updatePullRequestChat({ repoId: 'a', number: 5, archiveBoundChat: true })).toMatchObject({ archivedChatId: 'chat-a' });
        const archived = await store.getProcess('chat-a');
        expect(archived?.archived).toBe(true);
        expect(archived?.conversationTurns).toHaveLength(2);
        expect((await store.getProcess('chat-b'))?.archived).toBeFalsy();
        expect((await client().listPullRequestChats({ repoId: 'a', number: 5 })).chats).toEqual([]);
        expect((await client().listPullRequestChats({ repoId: 'b', number: 5 })).chats.map(c => c.chatId)).toEqual(['chat-b']);

        await client().updatePullRequestChat({ repoId: 'a', number: 5, chatId: 'chat-b' });
        expect((await client().listPullRequestChats({ repoId: 'a', number: 5 })).chats.map(c => c.chatId)).toEqual(['chat-b']);
    });

    it('archives a queued chat, which is stored with its queue prefix', async () => {
        await store.addProcess({
            id: 'queue_task-8', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: 'old', fullPrompt: 'old', conversationTurns: [],
        });
        await client().updatePullRequestChat({ repoId: 'a', number: 8, chatId: 'queue_task-8' });
        expect(await client().updatePullRequestChat({ repoId: 'a', number: 8, archiveBoundChat: true })).toMatchObject({ archivedChatId: 'task-8' });
        expect((await store.getProcess('queue_task-8'))?.archived).toBe(true);
    });

    it('unbinds a binding whose chat is gone and answers no archived chat', async () => {
        await client().updatePullRequestChat({ repoId: 'a', number: 4, chatId: 'missing-chat' });
        expect(await client().updatePullRequestChat({ repoId: 'a', number: 4, archiveBoundChat: true })).toMatchObject({ archivedChatId: '' });
        expect((await client().listPullRequestChats({ repoId: 'a', number: 4 })).chats).toEqual([]);
    });
});
