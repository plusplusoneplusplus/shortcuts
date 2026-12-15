import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConnectError, Code } from '@connectrpc/connect';
import { ChatService, createCocClient, createCocTransport, errorCodeOf, httpStatusOf } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('httpStatusOf', () => {
    it('maps Connect codes to the usual HTTP status and ignores other errors', () => {
        expect(httpStatusOf(new ConnectError('x', Code.NotFound))).toBe(404);
        expect(httpStatusOf(new ConnectError('x', Code.InvalidArgument))).toBe(400);
        expect(httpStatusOf(new ConnectError('x', Code.FailedPrecondition))).toBe(409);
        expect(httpStatusOf(new ConnectError('x', Code.Internal))).toBe(500);
        expect(httpStatusOf(new Error('x'))).toBeUndefined();
        expect(errorCodeOf(new Error('x'))).toBeUndefined();
    });

    it('prefers the status the server sent', () => {
        const error = new ConnectError('ended', Code.FailedPrecondition, { 'coc-http-status': '410', 'coc-error-code': 'SESSION_ENDED' });
        expect(httpStatusOf(error)).toBe(410);
        expect(errorCodeOf(error)).toBe('SESSION_ENDED');
    });
});

describe('ChatService send and note over the mock server', () => {
    let server: MockCocServer;
    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });
    const rpc = () => createCocClient(ChatService, createCocTransport({ baseUrl: server.url }));

    it('sends with composer options and answers how it was delivered', async () => {
        const res = await rpc().sendMessage({ chatId: 'chat-coc-icon', text: 'Use the blue one', options: { mode: 'ask', chatStyle: 'concise' }, workspaceId: 'repo-shortcuts', deliveryOnly: true });
        expect((res.delivery as { delivery?: string } | undefined)?.delivery).toBe('queued');
        const { messages } = await rpc().listMessages({ chatId: 'chat-coc-icon', pageSize: 50 });
        expect(messages.some(m => m.parts.some(p => p.kind.case === 'text' && p.kind.value === 'Use the blue one'))).toBe(true);
    });

    it('refusals carry the HTTP status callers read', async () => {
        expect(httpStatusOf(await rpc().sendMessage({ chatId: 'chat-missing', text: 'Hi', deliveryOnly: true }).catch(e => e))).toBe(404);
        expect(httpStatusOf(await rpc().sendMessage({ chatId: 'chat-coc-icon', text: '', deliveryOnly: true }).catch(e => e))).toBe(400);
    });

    it('retargets a Notes chat and derives the title', async () => {
        const res = await rpc().updateChat({ chat: { id: 'chat-coc-icon', note: { path: 'plans/next.md', title: '' } }, updateMask: { paths: ['note'] } });
        expect(res.chat?.note).toMatchObject({ path: 'plans/next.md', title: 'next' });
        expect(httpStatusOf(await rpc().updateChat({ chat: { id: 'chat-coc-icon', note: { path: '../escape.md', title: '' } }, updateMask: { paths: ['note'] } }).catch(e => e))).toBe(400);
    });
});
