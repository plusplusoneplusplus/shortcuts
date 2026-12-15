import { afterEach, describe, expect, it, vi } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { emitServerChange, serverChangesFake } from '../../helpers/server-changes';

vi.unmock('../../../src/react/api/chatChanges');
const mocks = vi.hoisted(() => ({ getChat: vi.fn() }));
vi.mock('../../../src/react/api/chatRpc', () => ({ chatRpc: () => ({ getChat: mocks.getChat }) }));
import { subscribeChatChanges, type ChatChange } from '../../../src/react/api/chatChanges';

const local = { options: {} } as never;
const remote = { options: { baseUrl: 'https://owner.example' } } as never;
const chat = (id: string, status = 'running') => ({
    id, createdAt: undefined, archived: false, folderId: '', metadata: { autoCompact: { enabled: true } },
    detail: { workspaceId: 'ws-1', status, type: 'chat', promptPreview: 'hi', workingDirectory: '/repo' },
});

afterEach(() => { serverChangesFake.reset(); mocks.getChat.mockReset(); });

describe('subscribeChatChanges', () => {
    it('re-reads each named chat once for every listener of its server', async () => {
        mocks.getChat.mockImplementation(async ({ id }: { id: string }) => ({ chat: chat(id) }));
        const first = vi.fn<(change: ChatChange) => void>();
        const second = vi.fn<(change: ChatChange) => void>();
        const other = vi.fn<(change: ChatChange) => void>();
        const stops = [subscribeChatChanges(local, first), subscribeChatChanges(local, second), subscribeChatChanges(remote, other)];
        emitServerChange('chats', ['ws-1'], ['c1', 'c1'], '');
        await vi.waitFor(() => expect(second).toHaveBeenCalledOnce());
        expect(mocks.getChat).toHaveBeenCalledOnce();
        expect(mocks.getChat.mock.calls[0][0]).toMatchObject({ id: 'c1' });
        expect(first.mock.calls[0][0]).toEqual({ id: 'c1', process: expect.objectContaining({
            id: 'c1', workspaceId: 'ws-1', status: 'running', workingDirectory: '/repo', autoCompact: { enabled: true },
        }) });
        expect(other).not.toHaveBeenCalled();
        for (const stop of stops) stop();
        expect(serverChangesFake.listeners.get('chats')?.size ?? 0).toBe(0);
    });

    it('hands a chat that is gone as removed, and reads nothing for a signal naming no chat', async () => {
        mocks.getChat.mockRejectedValue(new ConnectError('gone', Code.NotFound));
        const listener = vi.fn<(change: ChatChange) => void>();
        const stop = subscribeChatChanges(local, listener);
        emitServerChange('chats', [], [], '');
        expect(mocks.getChat).not.toHaveBeenCalled();
        emitServerChange('chats', ['ws-1'], ['c2'], '');
        await vi.waitFor(() => expect(listener).toHaveBeenCalledWith({ id: 'c2', removed: true }));
        stop();
    });
});
