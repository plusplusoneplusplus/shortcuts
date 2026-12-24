import { describe, expect, it, vi } from 'vitest';
import { APIError } from '../../../src/server/errors';
import { messagingCommandsFrontRegistration } from '../../../src/server/messaging/front-messaging-commands';
import { RemoteServerOfflineError } from '../../../src/server/servers/workspace-directory';

const chat = { id: 'c', metadata: { workspaceId: 'w' } };

function setup() {
    const compact = vi.fn(), listRemoteChats = vi.fn();
    const list = vi.fn(async () => ({
        servers: [{ server: 'local', serverKind: 'local', online: true }, { serverId: 's', server: 'devbox', serverKind: 'ssh', online: true }],
        entries: [
            { id: 'here', name: 'here', type: 'repo', server: 'local', serverKind: 'local', online: true },
            { id: 'remote:s:r', name: 'far', type: 'repo', server: 'devbox', serverKind: 'ssh', online: true },
            { id: 'remote:s:group-g', name: 'project', type: 'group', server: 'devbox', serverKind: 'ssh', online: true },
        ],
    }));
    const { queries } = messagingCommandsFrontRegistration({
        store: { getProcess: async (id: string) => id === 'c' ? chat : undefined } as never,
        compactFromMessaging: compact, workspaceDirectory: { list, listRemoteChats } as never,
    });
    const ask = (name: string, body: Record<string, unknown> = {}) => queries![name](body);
    return { ask, compact, listRemoteChats };
}

describe('what coc-server asks for the commands of the chat apps', () => {
    it('lists the remote servers and their repos by name', async () => {
        expect(await setup().ask('messaging-remotes')).toEqual({
            servers: [{ id: 's', name: 'devbox', kind: 'ssh', online: true }],
            repos: [{ serverId: 's', workspaceId: 'r', name: 'far', online: true }],
        });
    });

    it('reads a remote repo\'s chats, and tells an offline server from a failure', async () => {
        const { ask, listRemoteChats } = setup();
        const body = { serverId: 's', workspaceId: 'r', limit: 10 };
        listRemoteChats.mockResolvedValueOnce([{ id: 'q' }]);
        expect(await ask('messaging-remote-chats', body)).toEqual({ chats: [{ id: 'q' }] });
        expect(listRemoteChats).toHaveBeenCalledWith('s', 'r', 10);
        listRemoteChats.mockRejectedValueOnce(new RemoteServerOfflineError('devbox'));
        expect(await ask('messaging-remote-chats', body)).toBe('offline');
        listRemoteChats.mockRejectedValueOnce(new Error('refused'));
        await expect(ask('messaging-remote-chats', body)).rejects.toThrow('refused');
    });

    it('compacts a chat and says how it went', async () => {
        const { ask, compact } = setup();
        const origin = { connector: 'whatsapp', chatKey: 'k' };
        compact.mockResolvedValueOnce({ result: {}, tokensBefore: 9, tokensAfter: 3 });
        expect(await ask('messaging-compact', { chatId: 'c', instructions: 'short', origin })).toEqual({ outcome: 'done', tokensBefore: 9, tokensAfter: 3 });
        expect(compact).toHaveBeenLastCalledWith(chat, 'short', origin);
        for (const state of ['queued', 'running']) {
            compact.mockResolvedValueOnce({ result: { state }, taskId: 't' });
            expect(await ask('messaging-compact', { chatId: 'c', instructions: '', origin: null })).toEqual({ outcome: state });
        }
        expect(compact).toHaveBeenLastCalledWith(chat, undefined, undefined);
        expect(await ask('messaging-compact', { chatId: 'gone' })).toBeUndefined();
    });

    it('says why a chat can\'t be compacted, and fails for anything else', async () => {
        const { ask, compact } = setup();
        for (const [status, outcome] of [[400, 'noSession'], [409, 'busy'], [422, 'unsupported']] as const) {
            compact.mockRejectedValueOnce(new APIError(status, 'no'));
            expect(await ask('messaging-compact', { chatId: 'c' })).toEqual({ outcome });
        }
        compact.mockRejectedValueOnce(new APIError(500, 'broken'));
        await expect(ask('messaging-compact', { chatId: 'c' })).rejects.toThrow('broken');
    });
});
