/** Who runs the jobs that keep projects tidy, and what coc-server can ask while it does. */
import { afterEach, describe, expect, it, vi } from 'vitest';

const call = vi.hoisted(() => vi.fn());
vi.mock('@plusplusoneplusplus/coc-native', async original => ({
    ...await original<typeof import('@plusplusoneplusplus/coc-native')>(),
    internalChannel: () => ({ call }),
}));
import { startProjectUpkeep, type ProjectUpkeepDeps } from '../../../src/server/workspaces/project-upkeep';

function deps() {
    const register = vi.fn();
    const store = { getWorkspaces: vi.fn(async () => []), getDatabase: vi.fn(() => { throw new Error('no database here'); }) };
    return {
        register, store,
        all: {
            dataDir: '/nowhere', store, canvasStore: { moveProcessRecords: vi.fn() }, scheduler: { register },
            archiveSettings: () => ({ enabled: true, days: 7 }),
            activeChats: async (id: string) => new Set([`${id}-running`]),
            onRemindersDue: vi.fn(), log: vi.fn(),
        } as unknown as ProjectUpkeepDeps & { onRemindersDue: ReturnType<typeof vi.fn>; log: ReturnType<typeof vi.fn> },
    };
}

describe('startProjectUpkeep', () => {
    afterEach(() => { call.mockReset(); });

    it('runs every job here by default', () => {
        const { all, register } = deps();
        startProjectUpkeep(all, 'node');
        expect(register.mock.calls.map(([job]) => job.id)).toEqual([
            'projects:thread-reminders', 'project-chats:reconcile', 'project-threads:archive-resolved:start', 'project-threads:archive-resolved:daily',
        ]);
        expect(call).not.toHaveBeenCalled();
    });

    it('leaves them to coc-server, and never does its work when it fails', async () => {
        const { all, register, store } = deps();
        call.mockRejectedValue(new Error('disk full'));
        const upkeep = startProjectUpkeep(all, 'server');
        await upkeep.reconcileChats();
        expect(call).toHaveBeenCalledWith('projects', 'reconcile_chats', {}, expect.any(Number));
        expect(all.log).toHaveBeenCalledWith('[project-chats] reconcile failed: disk full');
        expect(register).not.toHaveBeenCalled();
        expect(store.getDatabase).not.toHaveBeenCalled();
    });

    it('answers what coc-server asks and passes on the threads that came back', async () => {
        const { all } = deps();
        const { front } = startProjectUpkeep(all, 'server');
        expect(await front.queries!['thread-archive-settings']({})).toEqual({ enabled: true, days: 7 });
        expect(await front.queries!['active-chats']({ projectId: 'group-a' })).toEqual(['group-a-running']);
        expect(await front.queries!['active-chats']({})).toBeUndefined();
        await front.events!['thread-reminders-due'].handle({ projectId: 'group-a', threadIds: '["t1","sandbox:x"]' });
        expect(all.onRemindersDue).toHaveBeenCalledWith('group-a', ['t1', 'sandbox:x']);
    });
});
