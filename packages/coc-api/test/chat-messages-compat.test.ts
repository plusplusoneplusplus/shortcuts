import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChatMessageError, ChatService, createChatMessagesFacade, createCocClient, createCocTransport } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('createChatMessagesFacade (message and note routes over ChatService)', () => {
    let server: MockCocServer;
    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });
    const facade = () => createChatMessagesFacade(createCocClient(ChatService, createCocTransport({ baseUrl: server.url })));
    const rpc = () => createCocClient(ChatService, createCocTransport({ baseUrl: server.url }));

    it('sends the old body and answers how it was delivered', async () => {
        const answer = await facade().sendMessage('chat-coc-icon', { content: 'Use the blue one', mode: 'ask', chatStyle: 'concise' }, { workspace: 'repo-shortcuts' });
        expect(answer.delivery).toBe('queued');
        const { messages } = await rpc().listMessages({ chatId: 'chat-coc-icon', pageSize: 50 });
        expect(messages.some(m => m.parts.some(p => p.kind.case === 'text' && p.kind.value === 'Use the blue one'))).toBe(true);
    });

    it('fails with the HTTP status callers read', async () => {
        const error = await facade().sendMessage('chat-missing', { content: 'Hi' }).catch(e => e);
        expect(error).toBeInstanceOf(ChatMessageError);
        expect(error).toMatchObject({ status: 404 });
        await expect(facade().sendMessage('chat-coc-icon', { content: '' })).rejects.toMatchObject({ status: 400 });
    });

    it('retargets a Notes chat and derives the title', async () => {
        expect(await facade().setChatNote('chat-coc-icon', { notePath: 'plans/next.md' })).toEqual({ notePath: 'plans/next.md', noteTitle: 'next' });
        expect((await rpc().getChat({ id: 'chat-coc-icon' })).chat?.note).toMatchObject({ path: 'plans/next.md', title: 'next' });
        await expect(facade().setChatNote('chat-coc-icon', { notePath: '../escape.md' })).rejects.toMatchObject({ status: 400 });
    });
});
