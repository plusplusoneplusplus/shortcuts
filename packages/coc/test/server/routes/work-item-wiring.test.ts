import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/server/work-items/work-item-executor', () => ({
    handleWorkItemTaskComplete: vi.fn().mockResolvedValue(undefined),
    autoVersionPlanFromResolvedComments: vi.fn().mockResolvedValue(undefined),
    saveGoalGrillingSpecFromResponse: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../src/server/work-items/work-item-task-file', () => ({
    upsertWorkItemTaskFile: vi.fn().mockResolvedValue(undefined),
    toTaskFileStatus: (s: string) => s,
}));

import { wireWorkItemTaskCompletion } from '../../../src/server/routes/work-item-wiring';
import { handleWorkItemTaskComplete, saveGoalGrillingSpecFromResponse } from '../../../src/server/work-items/work-item-executor';

function setup(workflowEnabled = true) {
    const bridge = new EventEmitter();
    const broadcastProcessEvent = vi.fn();
    const item = { id: 'wi-1', repoId: 'repo-1', title: 'Item', changes: [] };
    const workItemStore = { getWorkItem: vi.fn().mockResolvedValue(item), updateChange: vi.fn() };
    const store = { getProcess: vi.fn().mockResolvedValue(undefined), getWorkspaces: vi.fn().mockResolvedValue([]) };
    wireWorkItemTaskCompletion({
        bridge: bridge as any,
        store: store as any,
        workItemStore: workItemStore as any,
        dataDir: 'data',
        getWsServer: (() => ({ broadcastProcessEvent })) as any,
        getWorkflowEnabled: () => workflowEnabled,
    });
    return { bridge, broadcastProcessEvent, workItemStore };
}

describe('wireWorkItemTaskCompletion', () => {
    beforeEach(() => { vi.clearAllMocks(); });

    it('ignores non-update events and tasks that are still running', async () => {
        const { bridge } = setup();
        bridge.emit('queueChange', { type: 'added', task: { status: 'completed', payload: { workItemId: 'wi-1' } } });
        bridge.emit('queueChange', { type: 'updated', task: { status: 'running', payload: { workItemId: 'wi-1' } } });
        await new Promise(r => setTimeout(r, 0));
        expect(handleWorkItemTaskComplete).not.toHaveBeenCalled();
    });

    it('records a finished work item task and broadcasts the item', async () => {
        const { bridge, broadcastProcessEvent } = setup();
        bridge.emit('queueChange', {
            type: 'updated',
            task: { id: 't1', status: 'failed', error: 'boom', processId: 'p1', payload: { workItemId: 'wi-1', workItemStorageRepoId: 'origin-1', workspaceId: 'ws-1' } },
        });
        await vi.waitFor(() => expect(broadcastProcessEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'work-item-updated', workspaceId: 'origin-1' })));
        expect(handleWorkItemTaskComplete).toHaveBeenCalledWith('wi-1', 't1', { status: 'failed', error: 'boom', processId: 'p1' }, expect.anything(), 'origin-1');
        expect(broadcastProcessEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'tasks-changed', workspaceId: 'ws-1' }));
    });

    it('saves Goal grilling specs only when the workflow flag is on', async () => {
        const grilling = { type: 'updated', task: { id: 't2', status: 'completed', payload: { context: { workItemGoalGrilling: { workspaceId: 'ws', workItemId: 'wi-2' } } } } };
        setup(false).bridge.emit('queueChange', grilling);
        await new Promise(r => setTimeout(r, 0));
        expect(saveGoalGrillingSpecFromResponse).not.toHaveBeenCalled();
        setup(true).bridge.emit('queueChange', grilling);
        await vi.waitFor(() => expect(saveGoalGrillingSpecFromResponse).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws', workItemId: 'wi-2' })));
    });
});
