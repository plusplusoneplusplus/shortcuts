/** What Node does with left-over commands and failed tasks that coc-server looks after (COC_STORE_OWNER_RUNNING_WORK=server). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessStore, QueuedTask } from '@plusplusoneplusplus/forge';

const front = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async original => ({
    ...await original<typeof import('@plusplusoneplusplus/coc-native')>(),
    storeOwner: () => 'server',
    internalChannel: () => front,
}));

import type { InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import { endForceFailed } from '../../src/server/processes/end-force-failed';
import { BackgroundCommandsTracker } from '../../src/server/streaming/background-tasks-registry';

const server = { id: 'a', description: 'npm start', pid: 11 };
const gone = { id: 'b', pid: 12 };

function handedOver() {
    const terminateTree = vi.fn();
    const tracker = new BackgroundCommandsTracker({ isAlive: pid => pid !== gone.pid, captureTree: vi.fn(), terminateTree });
    tracker.handOver(front as unknown as InternalChannelClient);
    return { tracker, terminateTree };
}

describe('running work looked after by coc-server', () => {
    beforeEach(() => { front.call.mockReset().mockResolvedValue(null); });

    it('shows what a turn left running at once, then what coc-server says', () => {
        const { tracker } = handedOver();
        tracker.set('chat', [server, gone]);
        expect(tracker.get('chat')).toEqual([server]);
        expect(front.call).toHaveBeenCalledWith('running_work', 'set', { processId: 'chat', commands: [server, gone] });
        tracker.show('chat', []);
        expect(tracker.processIds()).toEqual([]);
    });

    it('shows nothing as running that coc-server does not follow', async () => {
        const { tracker } = handedOver();
        front.call.mockRejectedValue(new Error('gone'));
        tracker.set('chat', [server]);
        await vi.waitFor(() => expect(tracker.total()).toBe(0));
    });

    it('has coc-server stop them, and never does it itself', async () => {
        const { tracker, terminateTree } = handedOver();
        expect(await tracker.stop('chat')).toBe(false);
        tracker.show('chat', [server]);
        front.call.mockResolvedValue({ stopped: true, error: null });
        expect(await tracker.stop('chat')).toBe(true);
        front.call.mockResolvedValue({ stopped: false, error: 'It still runs.' });
        await expect(tracker.stop('chat')).rejects.toThrow('It still runs.');
        front.call.mockRejectedValue(new Error('gone'));
        await expect(tracker.stop('chat')).rejects.toThrow('gone');
        expect(terminateTree).not.toHaveBeenCalled();
    });

    it('leaves a task marked failed to coc-server', async () => {
        const [stopTaskWork, updateProcess] = [vi.fn(), vi.fn()];
        await endForceFailed({ stopTaskWork }, { updateProcess } as unknown as ProcessStore, { id: 't', processId: 'queue_t' } as QueuedTask, 'Lost');
        expect(front.call).toHaveBeenCalledWith('running_work', 'failed', { task: 't', reason: 'Lost' }, 60_000);
        expect(stopTaskWork).not.toHaveBeenCalled();
        expect(updateProcess).not.toHaveBeenCalled();
    });
});
