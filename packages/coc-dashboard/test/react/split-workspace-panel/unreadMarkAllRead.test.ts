import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CocClient } from '../../../src/react/api/coc-client';
import { markGroupRowRead, markGroupUnreadRead, markNativeTaskRead, markNativeUnreadRead } from '../../../src/react/features/chat/unreadMarkAllRead';
vi.mock('../../../src/react/features/chat/repoChatRows', async (importOriginal) =>
    (await import('../../../test/helpers/repo-chat-list-rpc')).repoChatRowsViaClient(await importOriginal()));


const patch = vi.hoisted(() => vi.fn());
const groupPage = vi.hoisted(() => vi.fn());
vi.mock('../../../src/react/hooks/preferences/seenStateApi', () => ({ patchSeenState: patch }));
vi.mock('../../../src/react/repos/repoGroupService', () => ({ getRepoGroupChats: groupPage }));
const completedAt = '2026-10-23T00:00:00.000Z';
const task = (id: string, extra: Record<string, unknown> = {}) => ({ id, workspaceId: 'same', type: 'chat', completedAt, ...extra });
const signal = () => new AbortController().signal;
const native = (history: ReturnType<typeof vi.fn>, baseUrl?: string) => ({
    client: { options: { baseUrl }, workspaces: { history } } as unknown as CocClient,
    workspaceId: 'same', tab: 'chats' as const, excluded: new Set<string>(), signal: signal(),
});
const group = (extra: Record<string, unknown> = {}) => ({
    groupId: 'group-a', membershipKey: 'members-a',
    sources: ['same', 'member'].map(workspaceId => ({ workspaceId, role: 'member', available: true })),
    counts: { unread: 2, partial: false }, running: [], queued: [], history: [], hasMore: false,
    ...extra,
});
const groupOptions = () => ({ groupId: 'group-a', baseUrl: 'https://owner.example', serverKey: 'owner', membershipKey: 'members-a', signal: signal() });
beforeEach(() => { vi.clearAllMocks(); patch.mockResolvedValue({}); });

describe('unread preview bulk read', () => {
    it.each([undefined, 'https://box-a.example', 'https://box-b.example'])('asks the exact %s owner for unread pages and writes through that client with the existing visibility rules', async baseUrl => {
        const history = vi.fn()
            .mockResolvedValueOnce({ history: [task('visible'), task('archived', { archived: true }), task('hidden', { mode: 'autopilot' })], hasMore: true })
            .mockResolvedValueOnce({ history: [task('not-loaded'), task('work-item', { workItemId: 'wi' }), task('task', { type: 'run-workflow' })], hasMore: false });
        const options = { ...native(history, baseUrl), excluded: new Set(['autopilot']) };
        await markNativeUnreadRead(options);
        expect(history.mock.calls).toEqual([
            ['same', { limit: 100, offset: 0, unseen: true }, { signal: options.signal }],
            ['same', { limit: 100, offset: 3, unseen: true }, { signal: options.signal }],
        ]);
        expect(patch).toHaveBeenCalledTimes(1);
        expect(patch).toHaveBeenCalledWith('same', [
            { processId: 'visible', seenAt: completedAt }, { processId: 'not-loaded', seenAt: completedAt },
        ], { baseUrl }, { signal: options.signal, client: options.client });
    });

    it('writes only rows whose server seen stamp differs, even from a server that ignores the unread filter, and keys the page-origin owner as local', async () => {
        const history = vi.fn().mockResolvedValue({ history: [
            task('read', { seenAt: completedAt }), task('stale', { seenAt: '2026-10-22T00:00:00.000Z' }), task('never'),
        ], hasMore: false });
        await markNativeUnreadRead(native(history, ''));
        expect(patch).toHaveBeenCalledWith('same', [
            { processId: 'stale', seenAt: completedAt }, { processId: 'never', seenAt: completedAt },
        ], { baseUrl: undefined }, expect.anything());
        patch.mockClear();
        history.mockResolvedValue({ history: [task('read', { seenAt: completedAt })], hasMore: false });
        await markNativeUnreadRead(native(history));
        expect(patch).not.toHaveBeenCalled();
    });

    it('does not mutate a truncated native list when a later page fails', async () => {
        const history = vi.fn().mockResolvedValueOnce({ history: [task('visible')], hasMore: true }).mockRejectedValueOnce(new Error('offline'));
        await expect(markNativeUnreadRead(native(history))).rejects.toThrow('offline');
        expect(patch).not.toHaveBeenCalled();
    });

    it('rejects native write failures and mismatched workspace owners', async () => {
        const history = vi.fn().mockResolvedValue({ history: [task('visible')], hasMore: false });
        patch.mockRejectedValueOnce(new Error('write failed'));
        await expect(markNativeUnreadRead(native(history))).rejects.toThrow('write failed');
        patch.mockClear();
        history.mockResolvedValue({ history: [task('wrong', { workspaceId: 'other' })], hasMore: false });
        await expect(markNativeUnreadRead(native(history))).rejects.toThrow('owner');
        expect(patch).not.toHaveBeenCalled();
    });

    it('revokes a pending native scan on scope change before dispatching writes', async () => {
        let resolve!: (page: unknown) => void;
        const history = vi.fn(() => new Promise(done => { resolve = done; }));
        const controller = new AbortController();
        const pending = markNativeUnreadRead({ ...native(history), signal: controller.signal });
        controller.abort();
        resolve({ history: [task('visible')], hasMore: false });
        await expect(pending).rejects.toThrow();
        expect(patch).not.toHaveBeenCalled();
    });

    it.each([undefined, 'https://box-a.example', 'https://box-b.example'])('paginates the full group unread scope on %s and batches equal chat ids separately by owner', async baseUrl => {
        groupPage.mockResolvedValueOnce(group({ history: [{ id: 'same-chat', ownerWorkspaceId: 'same', status: 'completed', endTime: completedAt }], hasMore: true, nextCursor: 'next' }))
            .mockResolvedValueOnce(group({ history: [{ id: 'same-chat', ownerWorkspaceId: 'member', status: 'failed', endTime: completedAt }] }));
        const options = { ...groupOptions(), baseUrl, serverKey: baseUrl ? 'owner' : 'local' };
        await markGroupUnreadRead(options);
        expect(groupPage).toHaveBeenNthCalledWith(2, 'group-a', { limit: 200, cursor: 'next' }, options.baseUrl, options.signal);
        expect(patch.mock.calls).toEqual(['same', 'member'].map(owner => [owner, [{ processId: 'same-chat', seenAt: completedAt }], { baseUrl: options.baseUrl }, { signal: options.signal }]));
    });

    it.each(['partial', 'membership', 'unavailable', 'incomplete'])('does not write when the paginated group scope is %s', async reason => {
        groupPage.mockResolvedValueOnce(group({ history: [{ id: 'a', ownerWorkspaceId: 'same', status: 'completed', endTime: completedAt }], hasMore: true, nextCursor: 'next' }))
            .mockResolvedValueOnce(group({
                ...(reason === 'partial' ? { counts: { unread: 2, partial: true } } : {}),
                ...(reason === 'membership' ? { membershipKey: 'members-b' } : {}),
                ...(reason === 'unavailable' ? { sources: [{ workspaceId: 'member', available: false }] } : {}),
            }));
        await expect(markGroupUnreadRead(groupOptions())).rejects.toThrow();
        expect(patch).not.toHaveBeenCalled();
    });

    it('refuses an unresolved remote owner and revokes a pending group scan before writes', async () => {
        await expect(markGroupUnreadRead({ ...groupOptions(), baseUrl: undefined })).rejects.toThrow('unavailable');
        expect(groupPage).not.toHaveBeenCalled();
        let resolve!: (page: unknown) => void;
        groupPage.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
        const controller = new AbortController();
        const pending = markGroupUnreadRead({ ...groupOptions(), signal: controller.signal });
        controller.abort();
        resolve(group());
        await expect(pending).rejects.toThrow();
        expect(patch).not.toHaveBeenCalled();
    });

    it('reports a failed owner batch after preserving successful owner writes', async () => {
        groupPage.mockResolvedValueOnce(group({ history: ['same', 'member'].map(ownerWorkspaceId => ({ id: 'chat', ownerWorkspaceId, status: 'completed', endTime: completedAt })) }));
        patch.mockImplementation(async owner => { if (owner === 'member') throw new Error('offline'); return {}; });
        await expect(markGroupUnreadRead(groupOptions())).rejects.toThrow('unread conversations remain');
        expect(patch).toHaveBeenCalledTimes(2);
    });
});

describe('unread preview single-row read', () => {
    it.each([[undefined, undefined], ['', undefined], ['https://box-b.example', 'https://box-b.example']])(
        'writes one native row through the exact %s owner client', async (clientBaseUrl, routeBaseUrl) => {
            const options = native(vi.fn(), clientBaseUrl);
            await markNativeTaskRead({ client: options.client, workspaceId: 'same', task: task('one'), signal: options.signal });
            expect(patch).toHaveBeenCalledWith('same', [{ processId: 'one', seenAt: completedAt }],
                { baseUrl: routeBaseUrl }, { signal: options.signal, client: options.client });
        });

    it('writes one group row to its member workspace on the group owner and refuses an unresolved remote owner', async () => {
        const s = signal();
        const row = { ownerWorkspaceId: 'member', canonicalId: 'queue_m1', item: { id: 'member:queue_m1', endTime: Date.parse(completedAt) } };
        await markGroupRowRead({ row, baseUrl: 'https://owner.example', serverKey: 'owner', signal: s });
        expect(patch).toHaveBeenCalledWith('member', [{ processId: 'queue_m1', seenAt: completedAt }], { baseUrl: 'https://owner.example' }, { signal: s });
        patch.mockClear();
        await expect(markGroupRowRead({ row, serverKey: 'owner', signal: s })).rejects.toThrow('owning server is unavailable');
        await expect(markGroupRowRead({ row: { ...row, item: { id: 'x' } }, serverKey: 'local', signal: s })).rejects.toThrow('not finished');
        expect(patch).not.toHaveBeenCalled();
    });
});
