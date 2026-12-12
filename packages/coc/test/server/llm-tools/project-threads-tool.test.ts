import { describe, it, expect, vi } from 'vitest';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createProjectThreadsTool, listProjectThreads } from '../../../src/server/llm-tools/project-threads-tool';

describe('project_threads', () => {
    const store = {
        getAllProcesses: vi.fn().mockResolvedValue([
            { id: 'queue_a', customTitle: 'Add login test', promptPreview: 'Add a test', status: 'running' },
            { id: 'queue_b', promptPreview: 'Look into CI', status: 'completed' },
        ]),
    } as unknown as ProcessStore;
    const threads = {
        list: vi.fn().mockResolvedValue([
            { id: 'rc1', title: 'Fix export', state: 'started', processId: 'queue_c', chatStatus: 'running', pullRequests: [{ name: 'repo', url: 'https://example.invalid/pr/1' }] },
            { id: 'rc2', title: 'Rename tab', state: 'failed', error: 'no sandbox' },
        ]),
    };

    it('lists folder children of the orchestrator and the project\'s sandbox threads', async () => {
        const rows = await listProjectThreads({ projectId: 'group-p', orchestratorProcessId: 'orch', store, threads });
        expect(store.getAllProcesses).toHaveBeenCalledWith(expect.objectContaining({ parentProcessId: 'orch' }));
        expect(threads.list).toHaveBeenCalledWith('group-p');
        expect(rows).toEqual([
            { title: 'Add login test', processId: 'queue_a', where: 'project folder', status: 'running' },
            { title: 'Look into CI', processId: 'queue_b', where: 'project folder', status: 'completed' },
            { title: 'Fix export', threadId: 'rc1', processId: 'queue_c', where: 'sandbox', status: 'running', pullRequests: [{ name: 'repo', url: 'https://example.invalid/pr/1' }] },
            { title: 'Rename tab', threadId: 'rc2', where: 'sandbox', status: 'failed', error: 'no sandbox' },
        ]);
    });

    it('reports questions and the chats a sandbox thread started', async () => {
        const rows = await listProjectThreads({
            projectId: 'group-p', orchestratorProcessId: 'orch', store: { getAllProcesses: vi.fn().mockResolvedValue([]) } as unknown as ProcessStore,
            threads: { list: vi.fn().mockResolvedValue([{
                id: 'rc1', title: 'Fix export', state: 'started', processId: 'queue_c', chatStatus: 'running', pendingAskUserCount: 1,
                sandboxChats: [{ processId: 'queue_d', promptPreview: 'Write tests', status: 'completed', parentProcessId: 'queue_c' }],
            }]) },
        });
        expect(rows).toEqual([
            { title: 'Fix export', threadId: 'rc1', processId: 'queue_c', where: 'sandbox', status: 'waiting for the user' },
            { title: 'Write tests', threadId: 'rc1', processId: 'queue_d', where: 'sandbox', status: 'completed' },
        ]);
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
