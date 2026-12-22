import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import {
    archiveResolvedThreads,
    pullRequestTaskIdsFromDatabase,
    type ResolvedThreadArchiverDeps,
} from '../../../src/server/workspaces/resolved-thread-archiver';
import { createProjectThreadsTool } from '../../../src/server/llm-tools/project-threads-tool';

const NOW = Date.parse('2026-12-14T00:00:00.000Z');
const OLD = '2026-10-01T00:00:00.000Z';
const RECENT = '2026-12-10T00:00:00.000Z';
const PROJECT = 'group-p';

type Group = ReturnType<NonNullable<ResolvedThreadArchiverDeps['readGroup']>>;

describe('archiveResolvedThreads', () => {
    let dir: string;
    let store: SqliteProcessStore;

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-archiver-'));
        store = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
        await store.registerWorkspace({ id: PROJECT, name: 'P', rootPath: path.join(dir, 'p') });
        await store.registerWorkspace({ id: 'repo-a', name: 'A', rootPath: path.join(dir, 'a') });
    });

    afterEach(() => {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    async function chat(id: string, status: AIProcess['status'], at: string, extra: Partial<AIProcess> & { workspaceId?: string } = {}) {
        const { workspaceId = PROJECT, ...rest } = extra;
        await store.addProcess({
            id, type: 'chat', status, promptPreview: id, fullPrompt: id,
            startTime: new Date(at), endTime: status === 'running' ? undefined : new Date(at),
            ...rest,
            metadata: { type: 'chat', workspaceId, ...(rest.metadata ?? {}) },
            lastEventAt: new Date(at),
        } as AIProcess);
    }

    function deps(group: Group, overrides: Partial<ResolvedThreadArchiverDeps> = {}): ResolvedThreadArchiverDeps {
        return {
            dataDir: dir,
            store,
            settings: () => ({ enabled: true, days: 30 }),
            readGroup: (_dataDir, id) => (id === PROJECT ? group : undefined),
            pullRequestTaskIds: () => new Set(),
            now: () => NOW,
            yieldBetweenBatches: async () => {},
            ...overrides,
        };
    }

    async function archivedIds(): Promise<string[]> {
        const { entries } = await store.getProcessSummaries({ archived: true });
        return entries.map(entry => entry.id).sort();
    }

    it('archives threads resolved before the retention cutoff and keeps the rest', async () => {
        await chat('cancelled-old', 'cancelled', OLD);
        await chat('adopted-old', 'completed', OLD);
        await chat('failed-adopted-old', 'failed', OLD);
        await chat('marked-old', 'completed', OLD);
        // Resolved 2 weeks ago: inside the 30-day window, though last active long before.
        await chat('marked-recent', 'completed', OLD, { metadata: { threadResolution: { resolved: true, at: '2026-11-30T00:00:00.000Z' } } as never });
        await chat('cancelled-recent', 'cancelled', RECENT);
        // Finished after adoptedAt with no Resolve mark: an open thread.
        await chat('open', 'completed', '2026-11-05T00:00:00.000Z');
        await chat('reopened', 'completed', OLD, { metadata: { threadResolution: { resolved: false, at: '2026-11-01T00:00:00.000Z' } } as never });
        await chat('running', 'running', OLD);
        await chat('queued', 'queued', OLD);
        await chat('in-queue', 'completed', OLD);
        await chat('with-pr', 'cancelled', OLD);
        await chat('queue_with-pr2', 'cancelled', OLD);
        await chat('orchestrator', 'completed', OLD);
        await chat('pinned', 'cancelled', OLD);
        store.pinProcess('pinned', OLD);
        await chat('repo-chat', 'cancelled', OLD, { workspaceId: 'repo-a' });
        const prLookups: string[][] = [];

        const result = await archiveResolvedThreads(deps({
            adoptedAt: '2026-11-01T00:00:00.000Z',
            orchestratorProcessId: 'orchestrator',
            threadMarks: { 'marked-old': { resolved: true, at: '2026-11-02T00:00:00.000Z' } },
        }, {
            readActiveIds: async id => new Set(id === PROJECT ? ['in-queue'] : []),
            pullRequestTaskIds: ids => { prLookups.push(ids); return new Set(ids.filter(id => id.startsWith('with-pr'))); },
        }));

        expect(await archivedIds()).toEqual(['adopted-old', 'cancelled-old', 'failed-adopted-old', 'marked-old']);
        expect(result).toEqual({ archived: 4, projects: 1 });
        // PR bindings are looked up by bare task id.
        expect(prLookups.flat()).toContain('with-pr2');
    });

    it('keeps chats waiting on the user and bot-controlled chats, and never deletes', async () => {
        await chat('asking', 'cancelled', OLD, { metadata: { __pendingAskUser: [{ id: 'q1', detached: true }] } as never });
        await chat('deciding', 'cancelled', OLD, { metadata: { __decisions: [{ state: 'open' }] } as never });
        await chat('bot', 'cancelled', OLD, { metadata: { botControl: { enabled: true } } as never });
        await chat('plain', 'cancelled', OLD);

        await archiveResolvedThreads(deps({ adoptedAt: '2026-11-01T00:00:00.000Z' }));

        expect(await archivedIds()).toEqual(['plain']);
        expect((await store.getProcessSummaries({ workspaceId: PROJECT })).total).toBe(4);
    });

    it('does nothing when the setting is off', async () => {
        await chat('cancelled-old', 'cancelled', OLD);
        const summaries = vi.spyOn(store, 'getProcessSummaries');
        const result = await archiveResolvedThreads(deps({}, { settings: () => ({ enabled: false, days: 30 }) }));
        expect(result).toEqual({ archived: 0, projects: 0 });
        expect(summaries).not.toHaveBeenCalled();
        expect(await archivedIds()).toEqual([]);
    });

    it('uses the configured retention period', async () => {
        await chat('ten-days', 'cancelled', '2026-12-04T00:00:00.000Z');
        await archiveResolvedThreads(deps({}, { settings: () => ({ enabled: true, days: 11 }) }));
        expect(await archivedIds()).toEqual([]);
        await archiveResolvedThreads(deps({}, { settings: () => ({ enabled: true, days: 9 }) }));
        expect(await archivedIds()).toEqual(['ten-days']);
    });

    it('works through a backlog in batches, yielding between them', async () => {
        for (let i = 0; i < 12; i++) {
            const at = new Date(Date.parse(OLD) + i * 60_000).toISOString();
            // Every third thread has a PR and stays, so kept rows sit between archived ones.
            await chat(`t-${String(i).padStart(2, '0')}`, 'cancelled', at);
        }
        const yields = vi.fn(async () => {});
        const archiveCalls: string[][] = [];
        const archive = store.archiveProcesses.bind(store);
        const result = await archiveResolvedThreads(deps({}, {
            batchSize: 5,
            yieldBetweenBatches: yields,
            store: Object.assign(Object.create(store), {
                archiveProcesses: (ids: string[]) => { archiveCalls.push(ids); archive(ids); },
                getProcessSummaries: store.getProcessSummaries.bind(store),
                getWorkspaces: store.getWorkspaces.bind(store),
            }),
            pullRequestTaskIds: ids => new Set(ids.filter(id => Number(id.slice(2)) % 3 === 0)),
        }));
        expect(result.archived).toBe(8);
        expect(archiveCalls.every(ids => ids.length <= 5)).toBe(true);
        expect(archiveCalls.length).toBeGreaterThan(1);
        expect(yields).toHaveBeenCalled();
        expect(await archivedIds()).toEqual(['t-01', 't-02', 't-04', 't-05', 't-07', 't-08', 't-10', 't-11']);
    });

    it('stops between batches when aborted', async () => {
        for (let i = 0; i < 6; i++) await chat(`t-${i}`, 'cancelled', OLD);
        const controller = new AbortController();
        const result = await archiveResolvedThreads(deps({}, {
            batchSize: 2,
            yieldBetweenBatches: async () => controller.abort(),
        }), controller.signal);
        expect(result.archived).toBe(2);
    });

    it('drops archived threads from project_threads and its resolved count', async () => {
        await chat('orchestrator', 'running', RECENT);
        await chat('old-1', 'cancelled', OLD);
        await chat('old-2', 'cancelled', OLD);
        await chat('recent', 'cancelled', RECENT);
        await chat('open', 'completed', RECENT);
        const tool = createProjectThreadsTool({
            projectId: PROJECT, orchestratorProcessId: 'orchestrator', store,
            threads: { list: async () => [] }, readMarks: () => ({ adoptedAt: '2026-11-01T00:00:00.000Z' }),
        });
        const read = async () => await tool.handler({ include_resolved: true } as never, {} as never) as {
            threads: Array<{ processId?: string }>; resolvedCount: number; archivedCount?: number; resolved: Array<{ processId?: string }>;
        };
        const before = await read();
        expect(before.resolvedCount).toBe(3);
        expect(before.archivedCount).toBeUndefined();

        await archiveResolvedThreads(deps({ adoptedAt: '2026-11-01T00:00:00.000Z', orchestratorProcessId: 'orchestrator' }));

        const after = await read();
        expect(after.threads.map(row => row.processId)).toEqual(['open']);
        expect(after.resolved.map(row => row.processId)).toEqual(['recent']);
        expect(after.resolvedCount).toBe(1);
        expect(after.archivedCount).toBe(2);
        // Archived threads stay readable.
        expect((await store.getProcess('old-1'))?.archived).toBe(true);
    });
});

describe('pullRequestTaskIdsFromDatabase', () => {
    it('finds bound task ids across origins and keeps everything without a database', () => {
        const db = new NativeDatabase(':memory:');
        db.exec('CREATE TABLE pull_request_chat_bindings (origin_id TEXT, pr_id TEXT, task_id TEXT)');
        const bind = db.prepare('INSERT INTO pull_request_chat_bindings VALUES (?, ?, ?)');
        bind.run('origin-1', '1', 'a');
        bind.run('origin-2', '1', 'c');
        bind.run('origin-2', '2', 'other');
        expect([...pullRequestTaskIdsFromDatabase(db, ['a', 'b', 'c'])].sort()).toEqual(['a', 'c']);
        // More ids than one SQL statement takes.
        const many = Array.from({ length: 1200 }, (_, i) => `task-${i}`);
        expect([...pullRequestTaskIdsFromDatabase(db, [...many, 'a'])]).toEqual(['a']);
        db.close();
        expect([...pullRequestTaskIdsFromDatabase(undefined, ['a', 'b'])]).toEqual(['a', 'b']);
    });
});
