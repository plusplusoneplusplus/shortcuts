import { describe, expect, it } from 'vitest';
import { create, fromBinary, toJson } from '@bufbuild/protobuf';
import { ListChatsResponseSchema, PullRequestSchema } from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createChatContext, type ChatContextDeps } from '../../../src/server/rpc/chat-context';

const running = new Map([['c1', [{ id: 'b1', description: 'npm test', pid: 42 }]]]);
const streaming = new Set(['live']);

const deps = {
    store: {
        getWorkspaces: async () => [{ id: 'ws-1' }],
        getLiveStreamingTurn: (id: string) => streaming.has(id) ? { content: 'now', timeline: [] } : undefined,
        lastOutputTimes: () => ({ live: '2026-01-01T00:00:00.000Z' }),
    } as unknown as ProcessStore,
    backgroundCommands: { get: (id: string) => running.get(id) ?? [], processIds: () => [...running.keys()] },
    machineName: () => 'host',
    pullRequests: { forChat: (id: string) => id === 'c1' ? [create(PullRequestSchema, { number: 7 })] : [] },
    chatUpdates: { folderOf: (_workspace: string, id: string) => id === 'c1' ? 'folder-1' : undefined },
    chatSettings: { getPad: async () => ({ rows: [{ id: 'r', key: 'k', value: 'v', updatedAt: '2026-01-01T00:00:00.000Z', updatedBy: 'ai' }], note: 'n', revision: 3 }) },
    botControlEnabled: () => true,
} as unknown as ChatContextDeps;

async function ask(body: Record<string, unknown>) {
    const answer = await createChatContext(deps).query(body) as { chats: string; running: string[]; lastOutput: object } | undefined;
    if (!answer?.chats) {return { answer };}
    const { chats } = toJson(ListChatsResponseSchema, fromBinary(ListChatsResponseSchema, Buffer.from(answer.chats, 'base64'))) as { chats: object[] };
    return { answer, chats };
}

describe('the chat-context query', () => {
    it('gives each asked chat only its live parts, in order', async () => {
        const { answer, chats } = await ask({ chats: [{ id: 'c2', workspaceId: 'ws-1' }, { id: 'c1', workspaceId: 'ws-1' }] });
        expect(answer).toMatchObject({ running: ['c1'], botControl: true, lastOutput: { live: '2026-01-01T00:00:00.000Z' } });
        const runLocation = { kind: 'RUN_LOCATION_KIND_SERVER', machine: 'host' };
        expect(chats).toEqual([
            { id: 'c2', runLocation },
            { id: 'c1', runLocation, pullRequests: [{ number: 7 }], backgroundCommands: [{ id: 'b1', description: 'npm test', pid: 42 }] },
        ]);
    });

    it('adds the parts of one chat read by its id', async () => {
        const { chats } = await ask({ chats: [{ id: 'c1', workspaceId: 'ws-1' }], parts: 'whole' });
        expect(chats).toMatchObject([{ id: 'c1', folderId: 'folder-1', workRepoIds: ['ws-1'], pad: { note: 'n', revision: '3', rows: [{ key: 'k' }] } }]);
    });

    it('adds only the folder of a chat read as its record', async () => {
        const { chats } = await ask({ chats: [{ id: 'live', workspaceId: 'ws-1' }, { id: 'c1', workspaceId: 'ws-1' }], parts: 'folder' });
        expect(chats).toHaveLength(2);
        expect(chats?.[1]).toMatchObject({ folderId: 'folder-1' });
        expect(chats?.[1]).not.toHaveProperty('pad');
    });

    it('sends the reply that is streaming with the whole chat', async () => {
        const { answer, chats } = await ask({ chats: [{ id: 'live', workspaceId: 'ws-1' }], parts: 'whole' });
        expect(chats).toHaveLength(1);
        expect(JSON.parse((answer as unknown as { live: string }).live)).toEqual({ content: 'now', timeline: [] });
        expect((await ask({ chats: [{ id: 'live', workspaceId: 'ws-1' }] })).answer).not.toHaveProperty('live');
    });

    it('refuses other bodies', async () => {
        for (const chats of [undefined, 'c1', [{ id: 'c1' }], [null], Array.from({ length: 501 }, () => ({ id: 'a', workspaceId: '' }))]) {
            expect((await ask({ chats })).answer).toBeUndefined();
        }
    });
});
