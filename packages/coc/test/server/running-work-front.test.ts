/** Left-over commands and failed tasks, which coc-server looks after (`rust/server/src/running_work/tests.rs` tests its part). */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const front = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async original => ({
    ...await original<typeof import('@plusplusoneplusplus/coc-native')>(),
    internalChannel: () => front,
}));

import { endForceFailed } from '../../src/server/processes/end-force-failed';
import { BackgroundCommandsTracker } from '../../src/server/streaming/background-tasks-registry';

const server = { id: 'a', description: 'npm start', pid: 11 };
const gone = { id: 'b', pid: 12 };

const newTracker = () => new BackgroundCommandsTracker({ isAlive: pid => pid !== gone.pid });

describe('running work looked after by coc-server', () => {
    beforeEach(() => { front.call.mockReset().mockResolvedValue(null); });

    it('shows what a turn left running at once, then what coc-server says', () => {
        const tracker = newTracker();
        tracker.set('chat', [server, gone]);
        expect(tracker.get('chat')).toEqual([server]);
        expect(front.call).toHaveBeenCalledWith('running_work', 'set', { processId: 'chat', commands: [server, gone] });
        tracker.show('chat', []);
        expect(tracker.processIds()).toEqual([]);
    });

    it('shows nothing as running that coc-server does not follow', async () => {
        const tracker = newTracker();
        front.call.mockRejectedValue(new Error('gone'));
        tracker.set('chat', [server]);
        await vi.waitFor(() => expect(tracker.total()).toBe(0));
    });

    it('has coc-server stop them', async () => {
        const tracker = newTracker();
        expect(await tracker.stop('chat')).toBe(false);
        tracker.show('chat', [server]);
        front.call.mockResolvedValue({ stopped: true, error: null });
        expect(await tracker.stop('chat')).toBe(true);
        front.call.mockResolvedValue({ stopped: false, error: 'It still runs.' });
        await expect(tracker.stop('chat')).rejects.toThrow('It still runs.');
        front.call.mockRejectedValue(new Error('gone'));
        await expect(tracker.stop('chat')).rejects.toThrow('gone');
    });

    it('leaves a task marked failed to coc-server', async () => {
        await endForceFailed({ id: 't' }, 'Lost');
        expect(front.call).toHaveBeenCalledWith('running_work', 'failed', { task: 't', reason: 'Lost' }, 60_000);
    });
});
