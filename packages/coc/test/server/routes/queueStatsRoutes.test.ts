import { describe, it, expect, vi } from 'vitest';
import { createQueueOps } from '../../../src/server/queue/queue-ops';

function createQueueManager({
    queued = [],
    running = [],
    stats,
}: {
    queued?: any[];
    running?: any[];
    stats?: any;
}) {
    const queueItems = queued;
    return {
        getQueueItems: vi.fn(() => queueItems),
        getQueued: vi.fn(() => queued),
        getRunning: vi.fn(() => running),
        getStats: vi.fn(() => ({
            queued: queued.length,
            running: running.length,
            completed: 0,
            failed: 0,
            cancelled: 0,
            total: queued.length + running.length,
            isPaused: false,
            isDraining: false,
            isAutopilotPaused: false,
            ...stats,
        })),
        getRepoGate: vi.fn(() => undefined),
    };
}

function createTask(overrides: Partial<any>) {
    return {
        id: 'task-1',
        repoId: 'repo-1',
        type: 'chat',
        priority: 'normal',
        status: 'queued',
        createdAt: 1,
        payload: { kind: 'chat', mode: 'ask', prompt: 'hello' },
        config: {},
        ...overrides,
    };
}

describe('queue ops list (GetQueue)', () => {
    it('aggregates repo-specific queued and running tasks for the every-repo list', async () => {
        const globalManager = createQueueManager({});
        const repoOneManager = createQueueManager({
            queued: [
                createTask({
                    id: 'classification-queued',
                    repoId: 'repo-1',
                    type: 'pr-classification',
                    payload: {
                        kind: 'pr-classification',
                        workspaceId: 'repo-1',
                        repoId: 'repo-1',
                        prId: '42',
                        headSha: 'abc1234',
                        prompt: 'classify',
                    },
                    displayName: 'Classify PR #42 [abc1234]',
                }),
            ],
        });
        const repoTwoManager = createQueueManager({
            running: [
                createTask({
                    id: 'chat-running',
                    repoId: 'repo-2',
                    status: 'running',
                    startedAt: 2,
                    processId: 'queue_chat-running',
                }),
            ],
        });
        const allQueues = new Map<string, any>([
            ['global', globalManager],
            ['repo-one', repoOneManager],
            ['repo-two', repoTwoManager],
        ]);
        const ops = createQueueOps({
            bridge: {
                registry: {
                    getQueueForRepo: vi.fn(() => globalManager),
                    getAllQueues: vi.fn(() => allQueues),
                },
            } as any,
            store: undefined,
            globalWorkspaceRootPath: 'global',
            state: { globalPaused: false, globalAutopilotPaused: false, resumeInProgress: new Set() },
        });

        const data = await ops.list();

        expect(data.queued).toEqual([
            expect.objectContaining({
                id: 'classification-queued',
                repoId: 'repo-1',
                type: 'pr-classification',
                displayName: 'Classify PR #42 [abc1234]',
            }),
        ]);
        expect(data.running).toEqual([
            expect.objectContaining({
                id: 'chat-running',
                repoId: 'repo-2',
                type: 'chat',
                status: 'running',
            }),
        ]);
        expect(data.stats).toEqual(expect.objectContaining({
            queued: 1,
            running: 1,
            total: 2,
        }));
    });

    it('keeps a repo-scoped list limited to the requested repo', async () => {
        const repoOneManager = createQueueManager({
            queued: [
                createTask({
                    id: 'repo-one-task',
                    repoId: 'repo-1',
                }),
            ],
        });
        const repoTwoManager = createQueueManager({
            queued: [
                createTask({
                    id: 'repo-two-task',
                    repoId: 'repo-2',
                }),
            ],
        });
        const ops = createQueueOps({
            bridge: {
                getManagerByRepoId: vi.fn((repoId: string) => repoId === 'repo-1' ? repoOneManager : repoTwoManager),
                registry: {
                    getQueueForRepo: vi.fn(),
                    getAllQueues: vi.fn(() => new Map<string, any>()),
                },
            } as any,
            store: undefined,
            globalWorkspaceRootPath: undefined,
            state: { globalPaused: false, globalAutopilotPaused: false, resumeInProgress: new Set() },
        });

        const data = await ops.list({ repoId: 'repo-1' });

        expect(data.queued).toEqual([
            expect.objectContaining({ id: 'repo-one-task', repoId: 'repo-1' }),
        ]);
        expect(data.queued).not.toEqual(
            expect.arrayContaining([expect.objectContaining({ id: 'repo-two-task' })]),
        );
    });

    describe('running work (busy, drain and update checks)', () => {
        function opsWith(managers: Map<string, any>, processes: Array<{ id: string; workspaceId?: string }>) {
            const getAllProcesses = vi.fn(async (filter: { workspaceId?: string; status?: string[] }) => {
                expect(filter.status).toEqual(['running', 'cancelling']);
                return processes.filter(p => !filter.workspaceId || p.workspaceId === filter.workspaceId)
                    .map(p => ({ id: p.id, status: 'running', metadata: { workspaceId: p.workspaceId } }));
            });
            const ops = createQueueOps({
                bridge: {
                    getManagerByRepoId: vi.fn((repoId: string) => managers.get(repoId)),
                    registry: { getQueueForRepo: vi.fn(), getAllQueues: vi.fn(() => managers) },
                } as any,
                store: { getAllProcesses } as any,
                globalWorkspaceRootPath: undefined,
                state: { globalPaused: false, globalAutopilotPaused: false, resumeInProgress: new Set() },
            });
            return { ops, getAllProcesses };
        }

        it('counts a running sandbox chat without a running task, and each chat once', async () => {
            const sandbox = createQueueManager({ running: [
                createTask({ id: 'sb-task', repoId: 'sandbox-sb1', status: 'running', processId: 'queue_sb-task' }),
            ] });
            const repo = createQueueManager({ running: [
                // A follow-up task runs an existing chat: same chat as its running process.
                createTask({ id: 'follow-up', repoId: 'repo-1', status: 'running', payload: { kind: 'chat', prompt: 'more', processId: 'queue_chat-a' } }),
            ] });
            const { ops } = opsWith(new Map([['sandbox-sb1', sandbox], ['repo-1', repo]]), [
                { id: 'queue_sb-task', workspaceId: 'sandbox-sb1' },
                { id: 'queue_chat-a', workspaceId: 'repo-1' },
                // Between tasks (or outside the queue): still running work.
                { id: 'queue_sb-other', workspaceId: 'sandbox-sb2' },
            ]);

            const { stats } = await ops.stats();
            expect(stats).toMatchObject({ running: 3, total: 3 });
            const list = await ops.list();
            expect(list.stats).toMatchObject({ running: 3 });
            expect(list.running).toHaveLength(2);
        });

        it('scopes running work to the asked workspace', async () => {
            const sandbox = createQueueManager({ running: [
                createTask({ id: 'sb-task', repoId: 'sandbox-sb1', status: 'running', processId: 'queue_sb-task' }),
            ] });
            const { ops, getAllProcesses } = opsWith(new Map([['sandbox-sb1', sandbox]]), [
                { id: 'queue_sb-task', workspaceId: 'sandbox-sb1' },
                { id: 'queue_sb-between', workspaceId: 'sandbox-sb1' },
                { id: 'queue_elsewhere', workspaceId: 'repo-9' },
            ]);

            expect((await ops.stats({ repoId: 'sandbox-sb1' })).stats.running).toBe(2);
            expect(getAllProcesses).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'sandbox-sb1' }));
        });

        it('keeps the task count when the store cannot be read', async () => {
            const repo = createQueueManager({ running: [createTask({ id: 't', status: 'running' })] });
            const { ops, getAllProcesses } = opsWith(new Map([['repo-1', repo]]), []);
            getAllProcesses.mockRejectedValueOnce(new Error('closed'));
            expect((await ops.stats()).stats.running).toBe(1);
        });
    });
});

