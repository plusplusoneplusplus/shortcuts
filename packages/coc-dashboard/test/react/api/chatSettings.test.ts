import { describe, it, expect, vi } from 'vitest';
import { CocApiError } from '../../../src/react/api/coc-client';

vi.unmock('../../../src/react/api/chatSettings');
const { chatSettings } = await import('../../../src/react/api/chatSettings');

type Call = { url: string; body: any };

function fakeClient(answer: (call: Call) => { status?: number; body: unknown }) {
    const calls: Call[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        const raw = init?.body;
        const text = typeof raw === 'string' ? raw : raw ? new TextDecoder().decode(raw as Uint8Array) : '';
        const call = { url: String(url), body: text ? JSON.parse(text) : undefined };
        calls.push(call);
        const { status = 200, body } = answer(call);
        return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    });
    return { client: { options: { baseUrl: 'https://owner.test', apiBasePath: '/api', fetch } } as any, calls };
}

describe('chatSettings over ChatService', () => {
    it('merges metadata through UpdateChat with null for removed keys', async () => {
        const { client, calls } = fakeClient(() => ({ body: { chat: { id: 'c1', metadata: { planFilePath: 'a.md' } } } }));
        const result = await chatSettings(client).patchMetadata('c1', { set: { planFilePath: 'a.md' }, unset: ['goalFilePath'] }, { workspace: 'ws' });
        expect(calls[0].url).toBe('https://owner.test/rpc/coc.v1.ChatService/UpdateChat');
        expect(calls[0].body).toEqual({ chat: { id: 'c1', metadata: { planFilePath: 'a.md', goalFilePath: null } }, updateMask: 'metadata' });
        expect(result).toEqual({ process: { id: 'c1', metadata: { planFilePath: 'a.md' } } });
    });

    it('maps compaction results and cancel', async () => {
        const { client, calls } = fakeClient(call => ({ body: call.body.cancel ? { chat: { id: 'c1' }, state: 'COMPACT_STATE_CANCELLED' }
            : { chat: { id: 'c1' }, state: 'COMPACT_STATE_COMPLETED', messagesRemoved: 4, tokensRemoved: '900' } }));
        expect(await chatSettings(client).compact('c1', '  focus  ')).toEqual({ state: 'completed', messagesRemoved: 4, tokensRemoved: 900 });
        expect(calls[0].body).toEqual({ chatId: 'c1', instructions: 'focus' });
        expect(await chatSettings(client).cancelCompaction('c1')).toEqual({ cancelled: true });
        expect(calls[1].body).toEqual({ chatId: 'c1', cancel: true });
    });

    it('saves the Chat Pad with its revision and reports a stale save as a 409 with the current pad', async () => {
        const current = { rows: [{ id: 'r1', key: 'Region', value: 'west', updatedAt: '2026-12-14T00:00:00Z', updatedBy: 'ai' }], note: '', revision: '3' };
        const { client, calls } = fakeClient(call => call.url.endsWith('/UpdateChat')
            ? { status: 409, body: { code: 'aborted', message: 'Chat Pad has changed.' } }
            : { body: { chat: { id: 'c1', pad: current } } });
        const error = await chatSettings(client).updatePad('c1', { rows: [{ key: 'Region', value: 'east' }], note: '', expectedRevision: 2 }).catch(e => e);
        expect(calls[0].body).toEqual({ chat: { id: 'c1', pad: { rows: [{ key: 'Region', value: 'east' }] } }, updateMask: 'pad', padRevision: '2' });
        expect(error).toBeInstanceOf(CocApiError);
        expect(error).toMatchObject({ status: 409, body: { revision: 3, rows: [{ id: 'r1', key: 'Region', value: 'west', updatedBy: 'ai' }] } });
    });

    it('cancels pending resumes with an unset field and resumes now with RetryNow', async () => {
        const { client, calls } = fakeClient(() => ({ body: { chat: { id: 'c1' } } }));
        await chatSettings(client).cancelUsageLimitRetry('c1');
        await chatSettings(client).cancelRestartResume('c1');
        await chatSettings(client).resumeAfterRestartNow('c1');
        expect(calls.map(c => [c.url.split('/').pop(), c.body.updateMask])).toEqual([
            ['UpdateChat', 'usageLimit'], ['UpdateChat', 'restartResume'], ['RetryNow', undefined],
        ]);
    });
});
