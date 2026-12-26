/** What this process has to do with the jobs that keep projects tidy, which coc-server runs. */
import { afterEach, describe, expect, it, vi } from 'vitest';

const call = vi.hoisted(() => vi.fn());
vi.mock('@plusplusoneplusplus/coc-native', async original => ({
    ...await original<typeof import('@plusplusoneplusplus/coc-native')>(),
    internalChannel: () => ({ call }),
}));
import { startProjectUpkeep, type ProjectUpkeepDeps } from '../../../src/server/workspaces/project-upkeep';

const deps = () => ({
    archiveSettings: () => ({ enabled: true, days: 7 }),
    activeChats: async (id: string) => new Set([`${id}-running`]),
    onRemindersDue: vi.fn(), log: vi.fn(),
}) satisfies ProjectUpkeepDeps;

describe('startProjectUpkeep', () => {
    afterEach(() => { call.mockReset(); });

    it('has the chats moved once at the start, and says when that fails', async () => {
        const all = deps();
        call.mockRejectedValue(new Error('disk full'));
        startProjectUpkeep(all);
        await vi.waitFor(() => expect(all.log).toHaveBeenCalledWith('[project-chats] reconcile failed: disk full'));
        expect(call.mock.calls).toEqual([['projects', 'reconcile_chats', {}, expect.any(Number)]]);
    });

    it('moves them once at a time and coalesces calls made during it', async () => {
        const finish: Array<(value: null) => void> = [];
        call.mockImplementation(() => new Promise(resolve => { finish.push(resolve); }));
        const { reconcileChats } = startProjectUpkeep(deps());
        const done = [reconcileChats(), reconcileChats(), reconcileChats()];
        expect(call).toHaveBeenCalledTimes(1);
        finish[0](null);
        await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
        finish[1](null);
        await Promise.all(done);
        expect(call).toHaveBeenCalledTimes(2);
    });

    it('answers what coc-server asks and passes on the threads that came back', async () => {
        call.mockResolvedValue(null);
        const all = deps();
        const { front } = startProjectUpkeep(all);
        expect(await front.queries!['thread-archive-settings']({})).toEqual({ enabled: true, days: 7 });
        expect(await front.queries!['active-chats']({ projectId: 'group-a' })).toEqual(['group-a-running']);
        expect(await front.queries!['active-chats']({})).toBeUndefined();
        await front.events!['thread-reminders-due'].handle({ projectId: 'group-a', threadIds: '["t1","sandbox:x"]' });
        expect(all.onRemindersDue).toHaveBeenCalledWith('group-a', ['t1', 'sandbox:x']);
    });
});
