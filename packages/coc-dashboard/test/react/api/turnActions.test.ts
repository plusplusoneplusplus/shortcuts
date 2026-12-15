import { describe, it, expect, vi } from 'vitest';
import { CocApiError } from '../../../src/react/api/coc-client';

vi.unmock('../../../src/react/api/turnActions');
const { turnActions } = await import('../../../src/react/api/turnActions');

type Call = { url: string; body: any };

function fakeClient(answer: (call: Call) => { status?: number; body: unknown; headers?: Record<string, string> }) {
    const calls: Call[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        const raw = init?.body;
        const text = typeof raw === 'string' ? raw : raw ? new TextDecoder().decode(raw as Uint8Array) : '';
        const call = { url: String(url), body: text ? JSON.parse(text) : undefined };
        calls.push(call);
        const { status = 200, body, headers = {} } = answer(call);
        return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
    });
    return { client: { options: { baseUrl: 'https://owner.test', apiBasePath: '/api', fetch } } as any, calls };
}

describe('turnActions over ChatService', () => {
    it('pins and archives a turn through UpdateMessage', async () => {
        const { client, calls } = fakeClient(call => ({ body: { message: { id: call.body.message.id, chatId: 'c1', ...(call.body.updateMask === 'pinned'
            ? { pinned: true, pinnedAt: '2026-12-14T00:00:00Z' } : { archived: true }) } } }));
        expect(await turnActions(client).pinTurn('c1', 3, true)).toEqual({ id: 'c1', turnIndex: 3, pinnedAt: '2026-12-14T00:00:00.000Z', archived: false });
        expect(calls[0].url).toBe('https://owner.test/rpc/coc.v1.ChatService/UpdateMessage');
        expect(calls[0].body).toEqual({ message: { id: 't3', chatId: 'c1', pinned: true }, updateMask: 'pinned' });
        expect(await turnActions(client).archiveTurn('c1', 2, true)).toEqual({ id: 'c1', turnIndex: 2, archived: true });
        expect(calls[1].body).toEqual({ message: { id: 't2', chatId: 'c1', archived: true }, updateMask: 'archived' });
    });

    it('rewinds through DeleteMessage and keeps the REST error code', async () => {
        const { client, calls } = fakeClient(call => call.body.messageId === 't1'
            ? { body: { text: 'hello', images: ['data:image/png;base64,AA=='], messagesRemoved: 3 } }
            : { status: 400, body: { code: 'failed_precondition', message: 'Conversation must be idle' }, headers: { 'coc-error-code': 'CONVERSATION_NOT_IDLE' } });
        expect(await turnActions(client).rewindTurn('c1', 1)).toEqual({ restored: { content: 'hello', images: ['data:image/png;base64,AA=='] }, turnsRemoved: 3 });
        expect(calls[0].url).toBe('https://owner.test/rpc/coc.v1.ChatService/DeleteMessage');
        const error = await turnActions(client).rewindTurn('c1', 4).catch(e => e);
        expect(error).toBeInstanceOf(CocApiError);
        expect(error).toMatchObject({ status: 409, code: 'CONVERSATION_NOT_IDLE', message: 'Conversation must be idle' });
    });

    it('answers an ask-user batch as given, and reports a gone batch as a 404', async () => {
        const { client, calls } = fakeClient(call => call.body.batchId === 'gone'
            ? { status: 404, body: { code: 'not_found', message: 'Question batch not found or already answered' } }
            : { body: { chat: { id: 'c1' } } });
        await turnActions(client).askUserResponse('c1', { batchId: 'b1', answers: [
            { questionId: 'q1', answer: 'a' }, { questionId: 'q2', answer: ['x', 'y'] }, { questionId: 'q3', answer: true },
            { questionId: 'q4', skipped: true, reason: 'unavailable' }, { questionId: 'q5', receipt: { ok: false, reason: 'import-failed' } },
        ] });
        expect(calls[0].url).toBe('https://owner.test/rpc/coc.v1.ChatService/AnswerQuestion');
        expect(calls[0].body).toEqual({ chatId: 'c1', batchId: 'b1', answers: [
            { questionId: 'q1', text: 'a' }, { questionId: 'q2', options: ['x', 'y'] }, { questionId: 'q3', yes: true },
            { questionId: 'q4', skipped: true, reason: 'unavailable' }, { questionId: 'q5', receipt: { reason: 'import-failed' } },
        ] });
        const error = await turnActions(client).askUserResponse('c1', { batchId: 'gone', answers: [{ questionId: 'q1', answer: 'a' }] }).catch(e => e);
        expect(error).toBeInstanceOf(CocApiError);
        expect(error.status).toBe(404);
    });
});
