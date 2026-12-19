import { describe, it, expect, vi } from 'vitest';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import {
    createProjectThreadsTool, formatProjectThreadsDigest, formatProjectThreadsDigestDelta, isResolvedThread, listProjectThreads, projectThreadsDigestEntries,
} from '../../../src/server/llm-tools/project-threads-tool';

const ADOPTED = '2026-12-12T00:00:00.000Z';
const BEFORE = '2026-12-11T00:00:00.000Z';
const AFTER = '2026-12-13T00:00:00.000Z';

/** Rows without `activityAt` (checked by the digest tests). */
function withoutActivity<T extends { activityAt?: string }>({ activityAt: _activityAt, ...row }: T): Omit<T, 'activityAt'> {
    return row;
}

function summaryStore(entries: object[]): ProcessStore {
    return {
        getProcessSummaries: vi.fn().mockResolvedValue({ entries, total: entries.length }),
        getAllProcesses: vi.fn(),
    } as unknown as ProcessStore;
}

describe('project_threads', () => {
    it('reports a finished thread with an open posted question as waiting, over a sandbox admission failure', async () => {
        const rows = await listProjectThreads({
            projectId: 'group-p', orchestratorProcessId: 'orch',
            store: summaryStore([{ id: 'completed', status: 'completed', pendingAskUserCount: 1 }]),
            threads: { list: vi.fn().mockResolvedValue([{
                id: 'rc', title: 'Recovered', state: 'failed', error: 'old admission failure', chatStatus: 'completed', pendingAskUserCount: 1,
                sandboxChats: [{ processId: 'child', status: 'completed', pendingAskUserCount: 1 }],
            }]) },
        });
        expect(rows.map(row => row.status)).toEqual(['waiting for the user', 'waiting for the user', 'waiting for the user']);
        expect(rows[1].error).toBeUndefined();
    });
    const store = summaryStore([
        { id: 'orch', status: 'running', promptPreview: 'Orchestrator', activityAt: AFTER },
        { id: 'queue_a', customTitle: 'Add login test', promptPreview: 'Add a test', status: 'running', parentProcessId: 'orch', activityAt: AFTER },
        { id: 'queue_b', promptPreview: 'Look into CI', status: 'completed', activityAt: AFTER },
        { id: 'queue_e', promptPreview: 'Sub task', status: 'completed', parentProcessId: 'queue_b', activityAt: AFTER },
        { id: 'queue_old', title: 'Old repo chat', promptPreview: 'Old', status: 'completed', activityAt: BEFORE },
        { id: 'queue_marked', promptPreview: 'Marked', status: 'completed', activityAt: AFTER, resolution: { resolved: true, at: AFTER } },
    ]);
    const threads = {
        list: vi.fn().mockResolvedValue([
            { id: 'rc1', title: 'Fix export', state: 'started', processId: 'queue_c', chatStatus: 'running', parentProcessId: 'orch', serverId: 'box', sandboxId: 'sb1', pullRequests: [{ name: 'repo', url: 'https://example.invalid/pr/1' }] },
            { id: 'rc2', title: 'Rename tab', state: 'failed', error: 'no sandbox', updatedAt: AFTER },
        ]),
    };
    const readMarks = () => ({ adoptedAt: ADOPTED });

    it('lists every project chat except the orchestrator, whoever started it, plus sandbox threads', async () => {
        const rows = await listProjectThreads({ projectId: 'group-p', orchestratorProcessId: 'orch', store, threads, readMarks });
        expect(store.getProcessSummaries).toHaveBeenCalledWith({ workspaceId: 'group-p', archived: false });
        expect(threads.list).toHaveBeenCalledWith('group-p');
        expect(rows.map(withoutActivity)).toEqual([
            { title: 'Add login test', processId: 'queue_a', startedBy: 'the orchestrator', where: 'project folder', status: 'running', resolved: false },
            { title: 'Look into CI', processId: 'queue_b', where: 'project folder', status: 'completed', resolved: false },
            { title: 'Sub task', processId: 'queue_e', startedBy: 'Look into CI', where: 'project folder', status: 'completed', resolved: false },
            { title: 'Old repo chat', processId: 'queue_old', where: 'project folder', status: 'completed', resolved: true },
            { title: 'Marked', processId: 'queue_marked', where: 'project folder', status: 'completed', resolved: true },
            { title: 'Fix export', threadId: 'rc1', processId: 'queue_c', startedBy: 'the orchestrator', where: 'sandbox', server: 'box', sandbox: 'sb1', status: 'running', resolved: false, pullRequests: [{ name: 'repo', url: 'https://example.invalid/pr/1' }] },
            { title: 'Rename tab', threadId: 'rc2', where: 'sandbox', status: 'failed', resolved: false, error: 'no sandbox' },
        ]);
    });

    it('lists chats a project pause stopped as paused, not resolved', async () => {
        const rows = await listProjectThreads({
            projectId: 'group-p', orchestratorProcessId: 'orch',
            store: summaryStore([{ id: 'p1', promptPreview: 'Paused one', status: 'cancelled' }, { id: 'c1', promptPreview: 'Cancelled', status: 'cancelled' }]),
            threads: { list: vi.fn().mockResolvedValue([{ id: 'rc', title: 'Sandbox', state: 'started', processId: 'p2', chatStatus: 'cancelled' }]) },
            readMarks: () => ({ adoptedAt: ADOPTED, pausedChats: ['p1', 'p2'] }),
        });
        expect(rows.map(row => [row.processId, row.status, row.resolved])).toEqual([
            ['p1', 'paused (continues when the project resumes)', false],
            ['c1', 'cancelled', true],
            ['p2', 'paused (continues when the project resumes)', false],
        ]);
    });

    it('reports questions and the chats a sandbox thread started', async () => {
        const rows = await listProjectThreads({
            projectId: 'group-p', orchestratorProcessId: 'orch', store: summaryStore([]),
            threads: { list: vi.fn().mockResolvedValue([{
                id: 'rc1', title: 'Fix export', state: 'started', processId: 'queue_c', chatStatus: 'running', pendingAskUserCount: 1,
                sandboxChats: [{ processId: 'queue_d', promptPreview: 'Write tests', status: 'completed', parentProcessId: 'queue_c' }],
            }]) },
        });
        expect(rows.map(withoutActivity)).toEqual([
            { title: 'Fix export', threadId: 'rc1', processId: 'queue_c', where: 'sandbox', status: 'waiting for the user', resolved: false },
            { title: 'Write tests', threadId: 'rc1', processId: 'queue_d', startedBy: 'Fix export', where: 'sandbox', status: 'completed', resolved: false },
        ]);
    });

    it('lists open threads in full and resolved ones as a count, paged on request', async () => {
        const tool = createProjectThreadsTool({ projectId: 'group-p', orchestratorProcessId: 'orch', store, threads, readMarks });
        const plain = await tool.handler({} as never, {} as never) as { threads: Array<{ processId?: string }>; resolvedCount: number; resolved?: unknown };
        expect(plain.resolvedCount).toBe(2);
        expect(plain.resolved).toBeUndefined();
        expect(plain.threads.map(row => row.processId)).toEqual(['queue_a', 'queue_b', 'queue_e', 'queue_c', undefined]);

        const page = await tool.handler({ include_resolved: true, limit: 1 } as never, {} as never) as { resolved: Array<{ processId: string }>; nextOffset?: number };
        expect(page.resolved.map(row => row.processId)).toEqual(['queue_old']);
        expect(page.nextOffset).toBe(1);
        const last = await tool.handler({ include_resolved: true, offset: 1, limit: 5 } as never, {} as never) as { resolved: Array<{ processId: string }>; nextOffset?: number };
        expect(last.resolved.map(row => row.processId)).toEqual(['queue_marked']);
        expect(last.nextOffset).toBeUndefined();
    });

    describe('sandbox threads whose sandbox was deleted or closed', () => {
        const REMOVED_AT = '2026-12-14T00:00:00.000Z';
        const list = (links: object[]) => ({ list: vi.fn().mockResolvedValue(links) });
        const base = { state: 'started', processId: 'queue_c', createdAt: BEFORE, updatedAt: AFTER };

        it('counts a deleted sandbox\'s thread as finished and resolved from its removal, open by default only until then', async () => {
            const tool = createProjectThreadsTool({
                projectId: 'group-p', orchestratorProcessId: 'orch', store: summaryStore([]),
                threads: list([{ ...base, id: 'rc1', title: 'Deleted', sandboxStatus: 'removed', resolvedAt: REMOVED_AT }]),
            });
            const plain = await tool.handler({} as never, {} as never) as { threads: unknown[]; resolvedCount: number };
            expect(plain).toEqual({ threads: [], resolvedCount: 1 });
            const all = await tool.handler({ include_resolved: true } as never, {} as never) as { resolved: unknown[] };
            expect(all.resolved?.map(withoutActivity)).toEqual([{ title: 'Deleted', threadId: 'rc1', processId: 'queue_c', where: 'sandbox', status: 'completed', resolved: true }]);
        });

        it('keeps an older server\'s deleted-sandbox thread with no resolve time open, but a project Resolve mark resolves it', async () => {
            const legacy = { ...base, id: 'rc1', title: 'Deleted', sandboxStatus: 'removed' };
            const open = await listProjectThreads({ projectId: 'group-p', orchestratorProcessId: 'orch', store: summaryStore([]), threads: list([legacy]) });
            expect(open[0]).toMatchObject({ status: 'completed', resolved: false });
            const marked = await listProjectThreads({
                projectId: 'group-p', orchestratorProcessId: 'orch', store: summaryStore([]), threads: list([legacy]),
                readMarks: () => ({ threadMarks: { 'sandbox:rc1': { resolved: true, at: REMOVED_AT } } }),
            });
            expect(marked[0]).toMatchObject({ status: 'completed', resolved: true });
        });

        it('lets a later project Reopen win over the removal, and keeps failed or preparing threads as they are', async () => {
            const rows = await listProjectThreads({
                projectId: 'group-p', orchestratorProcessId: 'orch', store: summaryStore([]),
                threads: list([
                    { ...base, id: 'rc1', title: 'Reopened', sandboxStatus: 'removed', resolvedAt: REMOVED_AT },
                    { ...base, id: 'rc2', title: 'Never started', state: 'failed', processId: undefined, sandboxStatus: 'removed', error: 'no sandbox' },
                    { ...base, id: 'rc3', title: 'Idle', sandboxStatus: 'ready', chatStatus: 'completed', activityAt: AFTER },
                ]),
                readMarks: () => ({ threadMarks: { 'sandbox:rc1': { resolved: false, at: '2026-12-15T00:00:00.000Z' } } }),
            });
            expect(rows.map(row => [row.threadId, row.status, row.resolved])).toEqual([
                ['rc1', 'completed', false],
                ['rc2', 'failed', false],
                ['rc3', 'completed', false],
            ]);
        });

        it('honours the resolve marks a host lists for a closed sandbox\'s thread and the chats it started', async () => {
            const rows = await listProjectThreads({
                projectId: 'group-p', orchestratorProcessId: 'orch', store: summaryStore([]),
                threads: list([{ ...base, id: 'rc1', title: 'Closed', sandboxStatus: 'parked', chatStatus: 'completed', activityAt: BEFORE, resolvedAt: AFTER,
                    sandboxChats: [{ processId: 'queue_d', title: 'Child', status: 'completed', activityAt: BEFORE, resolvedAt: AFTER }] }]),
            });
            expect(rows.map(row => [row.processId, row.resolved])).toEqual([['queue_c', true], ['queue_d', true]]);
        });
    });

    it('returns an error result instead of throwing', async () => {
        const tool = createProjectThreadsTool({
            projectId: 'group-p', orchestratorProcessId: 'orch', store,
            threads: { list: vi.fn().mockRejectedValue(new Error('offline')) },
        });
        expect(tool.name).toBe('project_threads');
        expect(await tool.handler({} as never, {} as never)).toEqual({ error: 'offline' });
    });
});

describe('isResolvedThread', () => {
    it('follows the Threads tab rule', () => {
        expect(isResolvedThread({ status: 'cancelled' })).toBe(true);
        expect(isResolvedThread({ status: 'running', activityAt: BEFORE }, ADOPTED)).toBe(false);
        expect(isResolvedThread({ status: 'completed', activityAt: BEFORE }, ADOPTED)).toBe(true);
        expect(isResolvedThread({ status: 'failed', activityAt: AFTER }, ADOPTED)).toBe(false);
        expect(isResolvedThread({ status: 'completed', activityAt: BEFORE })).toBe(false);
        // A Reopen mark wins over adoptedAt; a Resolve mark is the cutoff.
        expect(isResolvedThread({ status: 'completed', activityAt: BEFORE, mark: { resolved: false, at: AFTER } }, ADOPTED)).toBe(false);
        expect(isResolvedThread({ status: 'completed', activityAt: BEFORE, mark: { resolved: true, at: ADOPTED } })).toBe(true);
    });
});

describe('formatProjectThreadsDigest', () => {
    const now = Date.parse('2026-12-19T12:00:00.000Z');
    const row = (title: string, ago: number, resolved = false, status = 'completed') => ({
        title, processId: `p-${title}`, where: 'sandbox' as const, status, resolved,
        activityAt: new Date(now - ago * 60_000).toISOString(),
    });

    it('is empty when there is nothing to continue', () => {
        expect(formatProjectThreadsDigest([], now)).toBe('');
        expect(formatProjectThreadsDigest([row('old', 3 * 24 * 60, true)], now)).toBe('');
    });

    it('lists open threads, then recently resolved ones, newest first', () => {
        const text = formatProjectThreadsDigest([
            row('a', 90, false, 'running'), row('b', 5, false, 'waiting for the user'),
            row('c', 30, true), row('d', 3 * 24 * 60, true),
        ], now);
        const lines = text.split('\n');
        expect(lines[0]).toContain('Before starting a new thread');
        expect(lines.slice(1)).toEqual([
            '- "b" (thread: p-b; waiting for the user, active 5m ago)',
            '- "a" (thread: p-a; running, active 2h ago)',
            '- "c" (thread: p-c; resolved, active 30m ago)',
        ]);
    });

    it('caps the list', () => {
        const rows = Array.from({ length: 30 }, (_, i) => row(`t${i}`, i, false, 'running'));
        expect(formatProjectThreadsDigest(rows, now).split('\n')).toHaveLength(16);
    });

    it('sends only the threads that changed since the last list', () => {
        const before = [row('a', 90, false, 'running'), row('b', 5, false, 'running'), row('c', 30, true)];
        const previous = projectThreadsDigestEntries(before, now);
        expect(previous).toEqual([
            { id: 'p-b', title: 'b', state: 'running' },
            { id: 'p-a', title: 'a', state: 'running' },
            { id: 'p-c', title: 'c', state: 'resolved' },
        ]);
        // Only activity times moved: nothing to send.
        expect(formatProjectThreadsDigestDelta([row('a', 1, false, 'running'), row('b', 2, false, 'running'), row('c', 3, true)], previous, now)).toBe('');
        // b finished, d is new, c fell out of the 48-hour window.
        const lines = formatProjectThreadsDigestDelta([
            row('a', 90, false, 'running'), row('b', 1, false, 'waiting for the user'), row('c', 3 * 24 * 60, true), row('d', 0, false, 'running'),
        ], previous, now).split('\n');
        expect(lines[0]).toContain('changed since the last list');
        expect(lines.slice(1)).toEqual([
            '- "d" (thread: p-d; running, active 0m ago)',
            '- "b" (thread: p-b; waiting for the user, active 1m ago)',
            '- "c" (thread: p-c; no longer in the recent list)',
        ]);
    });

    it('keeps a delta of one changed thread far smaller than the full list', () => {
        const rows = Array.from({ length: 20 }, (_, i) => row(`Rust port layer 1: piece ${i} of the migration`, i * 10, false, 'running'));
        const previous = projectThreadsDigestEntries(rows, now);
        const next = rows.map((r, i) => i === 3 ? { ...r, status: 'idle' } : r);
        const full = formatProjectThreadsDigest(next, now);
        const delta = formatProjectThreadsDigestDelta(next, previous, now);
        expect(delta.split('\n')).toHaveLength(2);
        expect(delta.length).toBeLessThan(full.length / 5);
    });
});
