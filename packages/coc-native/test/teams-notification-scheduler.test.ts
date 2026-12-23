import { afterEach, describe, expect, it, vi } from 'vitest';
import { TeamsNotificationScheduler, type TeamsReadHints } from '../src/teams-notification-scheduler';

// The timing rules are unit-tested in Rust; this checks the real addon through its facade.
describe('TeamsNotificationScheduler facade', () => {
    const schedulers: TeamsNotificationScheduler[] = [];
    afterEach(() => { schedulers.splice(0).forEach(s => s.stop()); });
    function setup(scan = vi.fn(async (_hints: TeamsReadHints) => ({ success: true, retryAt: 0 }))) {
        const scheduler = new TeamsNotificationScheduler(scan);
        schedulers.push(scheduler);
        return { scheduler, scan };
    }

    it('syncs at startup with a full reconcile', async () => {
        const s = setup();
        s.scheduler.start();
        await vi.waitFor(() => expect(s.scan).toHaveBeenCalledOnce());
        expect(s.scan.mock.calls[0][0]).toMatchObject({ reconcile: true, rootMessageIds: [] });
    });

    it('passes targeted roots without reconciling', async () => {
        // A wake arms a 0 ms timer on the addon's own thread, so two wakes in a
        // row may or may not share a scan. Wakes that come in while a scan runs
        // always wait for it and then go out together, so hold the first scan.
        let release!: (result: { success: boolean; retryAt: number }) => void;
        const scan = vi.fn((_hints: TeamsReadHints) => new Promise<{ success: boolean; retryAt: number }>(r => {
            if (scan.mock.calls.length === 1) { release = r; } else { r({ success: true, retryAt: 0 }); }
        }));
        const s = setup(scan);
        s.scheduler.wake({ cause: 'message', rootMessageId: 'first' });
        await vi.waitFor(() => expect(scan).toHaveBeenCalledOnce());
        expect(scan.mock.calls[0][0]).toMatchObject({ reconcile: false, rootMessageIds: ['first'] });
        s.scheduler.wake({ cause: 'message', rootMessageId: 'a' });
        s.scheduler.wake({ cause: 'message', rootMessageId: 'b' });
        release({ success: true, retryAt: 0 });
        await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(2));
        expect(scan.mock.calls[1][0]).toMatchObject({ reconcile: false, rootMessageIds: ['a', 'b'] });
    });

    it('counts a throwing scan as a failed read and does not retry in a tight loop', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const s = setup(vi.fn(async () => { throw new Error('read failure'); }));
        s.scheduler.start();
        await vi.waitFor(() => expect(s.scan).toHaveBeenCalledOnce());
        await new Promise(r => setTimeout(r, 300));
        expect(s.scan).toHaveBeenCalledOnce();
        expect(error).toHaveBeenCalled();
        error.mockRestore();
    });

    it('aborts the in-flight scan on stop and ignores later wakes', async () => {
        let release!: (result: { success: boolean; retryAt: number }) => void;
        const scan = vi.fn((_hints: TeamsReadHints) => new Promise<{ success: boolean; retryAt: number }>(r => { release = r; }));
        const s = setup(scan);
        s.scheduler.start();
        await vi.waitFor(() => expect(scan).toHaveBeenCalledOnce());
        s.scheduler.stop();
        expect(scan.mock.calls[0][0].signal!.aborted).toBe(true);
        release({ success: true, retryAt: 0 });
        s.scheduler.wake({ cause: 'message' });
        await new Promise(r => setTimeout(r, 300));
        expect(scan).toHaveBeenCalledOnce();
    });
});
