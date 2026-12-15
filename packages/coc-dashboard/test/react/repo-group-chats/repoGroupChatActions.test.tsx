/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCocClientFor, resetSpaCocClientForTests } from '../../../src/react/api/cocClient';
import { applyRepoGroupChatAction, applyRepoGroupQueueControl } from '../../../src/react/repos/repoGroupChatActions';
import type { RepoGroupChatAction } from '../../../src/react/repos/repoGroupChatActions';
import type { RepoGroupChatRow } from '../../../src/react/repos/repoGroupChatFeed';
import { buildRepoGroupChatFeedModel } from '../../../src/react/repos/repoGroupChatFeed';

const sources = ['ws-a', 'ws-b'].map(workspaceId => ({ workspaceId, role: 'member' as const, available: true }));
function row(owner: string, action: RepoGroupChatAction): RepoGroupChatRow {
    return { key: `server|${owner}|same`, serverKey: 'server', ownerWorkspaceId: owner, ownerRole: 'member', canonicalId: 'same',
        section: action === 'cancel' ? 'running' : 'history',
        item: { id: 'same', pinnedAt: action === 'unpin' ? '2026-01-01' : undefined, archived: action === 'unarchive' } };
}
afterEach(() => { vi.restoreAllMocks(); resetSpaCocClientForTests(); });
describe('concrete owner actions', () => {
    it('cancels ordinary tasks and queued follow-ups by task id, but process-only queued jobs by owner-scoped process id', async () => {
        const client = getCocClientFor('https://owner.test');
        // Every cancel is a StopChat: queue tasks by their `queue_<task id>`
        // chat, process-only jobs by their chat id. StopChat carries no owner:
        // chat ids are unique per server, so the ws-b row (the second
        // queue_waiting call) is the one that fails.
        let waitingCalls = 0;
        const stopChat = vi.fn(async (req: { id: string }) => {
            if (req.id === 'queue_waiting' && ++waitingCalls === 2) {throw new Error('Owner B denied');}
            return {};
        });
        Object.assign(client, { chatRpc: { stopChat } });
        const model = buildRepoGroupChatFeedModel({
            groupId: 'grp', membershipKey: 'm1', sources, running: [], history: [], hasMore: false,
            counts: { total: 4, running: 0, queued: 4, history: 0, byOwner: {}, partial: false },
            queued: [
                { id: 'initial', queueTaskId: 'initial', ownerWorkspaceId: 'ws-a' },
                { id: 'follow', processId: 'existing-chat', queueTaskId: 'follow', ownerWorkspaceId: 'ws-a' },
                { id: 'queue_waiting', processId: 'queue_waiting', ownerWorkspaceId: 'ws-a' },
                { id: 'queue_waiting', processId: 'queue_waiting', ownerWorkspaceId: 'ws-b' },
            ],
        }, 'server');
        const result = await applyRepoGroupChatAction(model.queued, 'cancel', sources, 'https://owner.test');
        expect(stopChat.mock.calls).toEqual([
            [{ id: 'queue_initial', reason: '' }], [{ id: 'queue_follow', reason: '' }], [{ id: 'queue_waiting' }], [{ id: 'queue_waiting' }],
        ]);
        expect(result.succeededByOwner).toEqual({ 'ws-a': 3 });
        expect(result.failed).toEqual([{ key: 'server|ws-b|queue_waiting', ownerWorkspaceId: 'ws-b', error: 'Owner B denied' }]);
        const retry = await applyRepoGroupChatAction(model.queued.filter(row => result.failed.some(failure => failure.key === row.key)),
            'cancel', sources, 'https://owner.test');
        expect(retry.succeeded).toEqual(['server|ws-b|queue_waiting']);
        expect(stopChat).toHaveBeenCalledTimes(5);
        expect(stopChat).toHaveBeenLastCalledWith({ id: 'queue_waiting' });
    });

    it.each(['pin', 'unpin', 'archive', 'unarchive', 'delete', 'cancel'] as const)('routes %s separately for colliding ids and retains partial failures', async action => {
        const client = getCocClientFor('https://owner.test');
        const request = vi.spyOn(client, 'request').mockImplementation(async (_path, options) => {
            if (options?.query?.workspace === 'ws-b') throw new Error('Owner B denied');
            return {} as never;
        });
        // DeleteChat/StopChat carry no owner (chat ids are unique per server):
        // the ws-b row is applied second and fails.
        const remove = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('Owner B denied'));
        const cancel = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('Owner B denied'));
        Object.assign(client, { chatRpc: { deleteChat: remove, stopChat: cancel } });
        const result = await applyRepoGroupChatAction([row('ws-a', action), row('ws-b', action)], action, sources, 'https://owner.test');
        expect(result.succeeded).toEqual(['server|ws-a|same']);
        expect(result.succeededByOwner).toEqual({ 'ws-a': 1 });
        expect(result.failed).toEqual([{ key: 'server|ws-b|same', ownerWorkspaceId: 'ws-b', error: 'Owner B denied' }]);
        if (action === 'delete' || action === 'cancel') {
            expect((action === 'delete' ? remove : cancel).mock.calls).toEqual([[{ id: 'same' }], [{ id: 'same' }]]);
        } else {
            expect(request.mock.calls.map(call => call[1]?.query?.workspace)).toEqual(['ws-a', 'ws-b']);
        }
        expect(request.mock.calls.every(call => !String(call[0]).includes('group-ai'))).toBe(true);
    });

    it('never calls local APIs for unresolved remote or stale owners', async () => {
        const local = vi.spyOn(getCocClientFor(), 'request');
        const unavailable = await applyRepoGroupChatAction([row('ws-a', 'delete')], 'delete', sources);
        expect(unavailable.failed).toHaveLength(1);
        const stale = await applyRepoGroupChatAction([row('ws-a', 'cancel')], 'cancel', [{ ...sources[0], stale: true }], 'https://owner.test');
        expect(stale.failed).toHaveLength(1);
        expect(local).not.toHaveBeenCalled();
    });

    it.each(['pause', 'resume', 'delay'] as const)('targets exactly one owner queue for %s', async action => {
        // Queue controls are ChatService.UpdateQueue on the owner's repo queue.
        const client = getCocClientFor('https://owner.test');
        const updateQueue = vi.fn().mockResolvedValue({});
        Object.assign(client, { chatRpc: { updateQueue } });
        await applyRepoGroupQueueControl(sources[1], action, 'server', 'https://owner.test', 1);
        expect(updateQueue).toHaveBeenCalledTimes(1);
        expect(updateQueue).toHaveBeenCalledWith(action === 'delay'
            ? { repoId: 'ws-b', controls: { taskDelayMinutes: 1 }, updateMask: { paths: ['task_delay_minutes'] } }
            : { repoId: 'ws-b', controls: { paused: action === 'pause', pausedUntil: undefined }, updateMask: { paths: ['paused'] } });
    });
});
