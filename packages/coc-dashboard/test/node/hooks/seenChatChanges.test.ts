import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { FieldMaskSchema } from '@bufbuild/protobuf/wkt';
import { ChatService, createCocClient, createCocTransport, startMockCocServer, type MockCocServer } from '@plusplusoneplusplus/coc-api';
import { CocClient } from '../../../src/react/api/coc-client';
import { resetServerChanges } from '../../../src/react/api/serverChanges';
import { onChatChanges, SEEN_RELOAD_DELAY_MS } from '../../../src/react/hooks/preferences/seenStateApi';

// The real change stream, against the coc-api mock server: no faked events.
vi.unmock('../../../src/react/api/serverChanges');

describe('onChatChanges (seen maps follow reads made on another device)', () => {
    let server: MockCocServer;
    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { resetServerChanges(); await server.close(); });

    it('fires when another client marks a chat of its workspace read, and not for other workspaces', async () => {
        const rpc = createCocClient(ChatService, createCocTransport({ baseUrl: server.url }));
        const chat = (await rpc.listChats({ allProjects: true })).chats.find(c => c.repoId || c.projectId)!;
        const workspaceId = chat.projectId || chat.repoId;
        const client = new CocClient({ baseUrl: server.url });

        const mine = vi.fn();
        const other = vi.fn();
        const stopMine = onChatChanges(new Set([workspaceId]), server.url, mine, client);
        const stopOther = onChatChanges(new Set(['no-such-workspace']), server.url, other, client);
        try {
            // Let the change stream connect before the write.
            await new Promise(resolve => setTimeout(resolve, 300));
            await rpc.updateChat({ chat: { id: chat.id, unread: false }, updateMask: create(FieldMaskSchema, { paths: ['unread'] }) });
            await vi.waitFor(() => expect(mine).toHaveBeenCalledTimes(1), { timeout: 5_000 });
            await new Promise(resolve => setTimeout(resolve, SEEN_RELOAD_DELAY_MS + 100));
            expect(other).not.toHaveBeenCalled();
        } finally {
            stopMine();
            stopOther();
        }
    });
});
