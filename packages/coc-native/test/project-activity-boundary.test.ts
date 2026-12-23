/**
 * N-API boundary tests for project activity.
 *
 * `rust/core/tests/project_activity.rs` pins the Rust core against the
 * TypeScript it replaced. This checks the crossing as coc sees it: `undefined`
 * results, dates, error classes and the wrappers' own argument mapping.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import * as activity from '../src/project-activity';
import { InvalidRepoGroupChatQueryError, parseRepoGroupChatFeedQuery, ProjectChatFeed, StaleRepoGroupCursorError } from '../src/project-chat-feed';
import { NativeDatabase } from '../src/sqlite';
import * as mcp from '../src/workspace-mcp';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: { ops: Array<{ op: any; result: any; posix?: boolean }>; feeds: Array<{ sources: any[] }> } =
    JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'project_activity', 'golden.json'), 'utf8'));

const times = (usage: any) => ({ ...usage, threads: usage.threads.map((t: any) => ({ ...t, startedAt: t.startedAt?.getTime() })) });
const dated = (usage: any) => usage && { ...usage, threads: usage.threads.map((t: any) => ({ ...t, ...(t.startedAt === undefined ? {} : { startedAt: new Date(t.startedAt) }) })) };

/** Each operation through the wrapper that coc calls for it. */
const wrappers: Record<string, (op: any) => unknown> = {
    anchorMcpServer: op => mcp.anchorStdioServer(op.config, op.rootPath),
    mcpFingerprint: op => mcp.mcpConnectionFingerprint(op.config),
    mergeMcpServers: op => mcp.mergeWorkspaceMcpServers(op),
    runtimeMcpServers: op => mcp.toRuntimeMcpServers(op.servers, op.enabledMcpServers, op.enabledMcpTools),
    parseFeedQuery: op => {
        try {
            return { query: parseRepoGroupChatFeedQuery(new URLSearchParams(op.params)) };
        } catch (error) {
            expect(error).toBeInstanceOf(InvalidRepoGroupChatQueryError);
            return { invalid: (error as Error).message };
        }
    },
    apportion: op => activity.apportionMatchQuota(op.counts, op.cap),
    contentSearch: op => activity.planGroupContentSearch(op),
    rankNames: op => activity.rankGroupNameMatches({
        ...op,
        searches: op.searches.map((s: any) => s?.map(([tier, score, targetLen, pathLen, snapshotIndex]: number[]) => ({ score, ranking: { tier, targetLen, pathLen, snapshotIndex } }))),
    }),
    dueThreads: op => activity.dueResolvedThreads(op),
    usageSummary: op => times(activity.summarizeProjectUsage(op.chats)),
    mergeUsage: op => times(activity.mergeProjectUsage({ ...op, local: dated(op.local), servers: op.servers.map((s: any) => ({ ...s, usage: dated(s.usage) })) })),
    githubRepos: op => activity.githubRepoSummaries(op.list, op.query, op.exact),
    adoNames: op => activity.adoListedNames(op.json, op.key),
    adoRepos: op => activity.adoRepoSummaries(op.json),
    rankRepos: op => activity.rankRemoteRepos(op.repos, op.query),
    notificationSwitches: op => activity.effectiveNotificationSwitches(op.set),
};

describe('project activity replays the pre-port golden', () => {
    it.each(Object.keys(wrappers))('%s', name => {
        const cases = golden.ops.filter(({ op }) => op.op === name);
        expect(cases.length).toBeGreaterThan(0);
        for (const { op, result, posix } of cases) {
            if (posix && process.platform === 'win32') continue;
            expect(wrappers[name](op) ?? null, JSON.stringify(op).slice(0, 300)).toEqual(result);
        }
    });

    it('covers every recorded operation', () => {
        expect(new Set(golden.ops.map(({ op }) => op.op))).toEqual(new Set(Object.keys(wrappers)));
    });
});

describe('project chat feed', () => {
    const head = (id: string, hour: number, extra: { type?: string; status?: string; pinned?: string } = {}) => {
        const at = `2026-01-01T0${hour}:00:00.000Z`;
        return [id, extra.type ?? 'chat', extra.status ?? 'completed', 0, extra.pinned ?? null, at, at, null, 0, 0];
    };
    const open = (params: string, heads = [head('a', 1), head('b', 2), head('c', 3), head('hidden', 4, { type: 'pr-classification' })]) => {
        const feed = new ProjectChatFeed(['group-p', 'repo'], parseRepoGroupChatFeedQuery(new URLSearchParams(params)));
        const added = feed.addChats(1, JSON.stringify(heads));
        feed.addChats(0, '[]');
        feed.finish(0);
        feed.finish(1);
        return { feed, added };
    };

    it('pages through finished chats and refuses a cursor from another list', () => {
        const first = open('limit=2').feed.page();
        expect(first.history).toEqual([[1, 'c'], [1, 'b']]);
        expect(first.hasMore).toBe(true);
        const cursor = first.nextCursor!;
        expect(open(`limit=2&cursor=${cursor}`).feed.page()).toMatchObject({ history: [[1, 'a']], hasMore: false });
        expect(() => open(`limit=2&type=chat&cursor=${cursor}`).feed.page()).toThrow(StaleRepoGroupCursorError);
        expect(() => open(`cursor=${cursor}`, [head('a', 5)]).feed.page()).toThrow(StaleRepoGroupCursorError);
        expect(() => open('cursor=nope').feed.page()).toThrow('Invalid "cursor" parameter');
    });

    it('asks for the chats behind active rows and answers with their record numbers', () => {
        const feed = new ProjectChatFeed(['group-p'], parseRepoGroupChatFeedQuery(new URLSearchParams()));
        feed.addQueue(0, {
            running: [{ id: 'one', type: 'chat', ms: 5, text: '' }, { type: 'chat', ms: 5, text: '' }],
            queued: [{ id: 'one', type: 'chat', ms: 5, text: '' }, { id: 'two', type: 'chat', ms: 5, text: '' }],
        });
        expect(feed.addChats(0, JSON.stringify([head('two', 1), head('three', 1, { status: 'running' }), head('pin', 1, { pinned: '2026-01-02T00:00:00.000Z' })])))
            .toEqual([['two', 3], ['three', 'running']]);
        feed.addActive(0, [{ id: 'three', at: 4, text: '' }]);
        feed.finish(0);
        expect(feed.page()).toMatchObject({ running: [[0, 0], [0, 4]], queued: [[0, 3]], history: [], pinned: [[0, 'pin']] });
        expect(feed.ownersOf(['pin', 'three', 'nobody'])).toEqual(['group-p', 'group-p', undefined]);
        expect(feed.unread(0, { two: '2026-01-01T01:00:00.000Z' })).toBe(1);
        expect(feed.counts(1)).toEqual({ total: 4, running: 2, queued: 1, history: 1, unread: 1, byOwner: { 'group-p': 4 }, partial: false });
        feed.fail(0);
        expect(feed.counts()).toEqual({ total: 3, running: 2, queued: 1, history: 0, byOwner: { 'group-p': 3 }, partial: true });
    });
});

describe('project activity wrappers', () => {
    const project = { id: 'group-p', name: 'P', orchestratorProcessId: 'main' };

    it('watches chats and holds back what the project turned off', () => {
        const watcher = new activity.ProjectChatWatcher();
        const chat = { id: 'main', status: 'running', asks: 0, openDecisionIds: [] };
        expect(watcher.changed(chat)).toBeUndefined();
        expect(watcher.changed({ ...chat, openDecisionIds: ['d1'] })).toEqual({ change: 'decision', decisionId: 'd1' });
        expect(watcher.changed({ ...chat, status: 'completed' })).toEqual({ change: 'finished' });
        const shown = { id: 'main', workspaceId: 'group-p', title: 'Main' };
        expect(activity.projectChatNotification({ change: 'finished', chat: shown, project, text: 'Done' }))
            .toEqual({ projectId: 'group-p', projectName: 'P', chatId: 'main', kind: 'project_chat', title: 'Main', body: 'Done', projectChat: true });
        expect(activity.projectChatNotification({ change: 'finished', chat: { ...shown, id: 'other' }, project })).toBeUndefined();
        expect(activity.projectReminderNotification({ chat: shown, project })?.body).toBe('Reminder: back from being set aside');
        const quiet = { ...project, notifications: { needsInput: false } };
        expect(activity.projectReminderNotification({ chat: shown, project: quiet })).toBeUndefined();

        const remote = { linkId: 'l', chatId: 'c', status: 'running', asks: 0, openDecisions: 0 };
        expect(watcher.remoteChanged(remote)).toBeUndefined();
        expect(watcher.remoteChanged({ ...remote, asks: 1 })).toBe('ask');
        expect(activity.remoteThreadNotification({ change: 'ask', chat: { linkId: 'l', chatId: 'c', linkChat: false, title: '' }, project }))
            .toMatchObject({ threadId: 'sandbox:l:c', title: 'Thread', kind: 'needs_input' });
    });

    it('reads and moves chats in the process database', () => {
        const db = new NativeDatabase(':memory:');
        db.exec(`CREATE TABLE processes (id TEXT, workspace_id TEXT, status TEXT, metadata TEXT);
            CREATE TABLE wakeups (process_id TEXT, workspace_id TEXT);
            CREATE TABLE task_groups (workspace_id TEXT, group_id TEXT, title TEXT, type TEXT, hidden INTEGER);
            CREATE TABLE task_group_members (workspace_id TEXT, group_id TEXT, process_id TEXT);
            INSERT INTO task_groups VALUES ('repo', 'f1', 'Folder', 'chat-folder', 0), ('repo', 'f2', 'Hidden', 'chat-folder', 1);
            INSERT INTO task_group_members VALUES ('repo', 'f1', 'c1'), ('repo', 'f2', 'c2');
            INSERT INTO processes VALUES ('c1', 'repo', 'completed', '{}')`);
        const chats = new activity.ProjectChatsStore(db);
        expect(chats.folders('repo')).toEqual(new Map([['c1', { folderId: 'f1', folderName: 'Folder' }]]));
        expect(chats.search('repo', '--')).toEqual(new Map());
        expect(chats.reconcile(new Map([['repo', 'group-p']]), ['repo', 'group-p'], 'pads')).toEqual([{ id: 'c1', from: 'repo', to: 'group-p', restored: false }]);
        expect(() => chats.pullRequestCounts(['x'])).toThrow(/pull_request_chat_bindings/);
        db.close();
    });

    it('names the project that owns each repo', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-owners-'));
        const group = (id: string, file: object) => {
            fs.mkdirSync(path.join(root, 'repos', id), { recursive: true });
            fs.writeFileSync(path.join(root, 'repos', id, 'group.json'), JSON.stringify(file));
        };
        group('group-a', { name: 'A', members: ['one', 'both', 'gone'] });
        group('group-b', { name: 'B', members: ['both'] });
        group('group-c', { name: 'C', members: ['kept'], memberChatsInRepos: true });
        const ids = ['group-a', 'group-b', 'group-c', 'one', 'both', 'kept'];
        const store: any = { getWorkspaces: async () => ids.map(id => ({ id, name: id, rootPath: root })) };
        expect(await activity.projectChatOwners(root, store)).toEqual(new Map([['one', 'group-a']]));
        fs.writeFileSync(path.join(root, 'x'), 'abc');
        expect((await activity.folderSize(root)).count).toBe(4);
        expect(await activity.folderSize(path.join(root, 'none'))).toEqual({ count: 0, bytes: 0 });
        fs.rmSync(root, { recursive: true, force: true });
    });
});
