import { describe, expect, it, vi } from 'vitest';

vi.unmock('../../../src/react/features/notes/noteChats');

import { createNoteChat } from '../../../src/react/features/notes/noteChats';

describe('createNoteChat over ChatService.CreateChat', () => {
    it('enqueues the note chat task on the client server and answers the queue task id', async () => {
        const bodies: unknown[] = [];
        const fetch = vi.fn(async (url: string, init?: RequestInit) => {
            bodies.push({ url, body: JSON.parse(typeof init?.body === 'string' ? init.body : new TextDecoder().decode(init?.body as Uint8Array)) });
            return new Response(JSON.stringify({ chat: { id: 'queue_t1', queue: { id: 't1' } } }), { headers: { 'Content-Type': 'application/json' } });
        });
        const client = { options: { baseUrl: 'http://owner.test', apiBasePath: '/api', fetch } } as never;
        const res = await createNoteChat(client, 'ws-1', { prompt: 'Hi', notePath: 'a/b.md', noteTitle: 'B', scope: 'per-note', effortTier: 'high' } as never);
        expect(res).toEqual({ task: { id: 't1' } });
        expect(bodies[0]).toMatchObject({
            url: 'http://owner.test/rpc/coc.v1.ChatService/CreateChat',
            body: { task: {
                type: 'chat', priority: 'normal', config: { effortTier: 'high' },
                payload: { kind: 'chat', mode: 'ask', prompt: 'Hi', workspaceId: 'ws-1', context: { noteChat: { notePath: 'a/b.md', noteTitle: 'B', scope: 'per-note' } } },
            } },
        });
    });
});
