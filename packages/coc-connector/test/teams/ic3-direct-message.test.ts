import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeTeamsError } from '@plusplusoneplusplus/coc-native';
const native = vi.hoisted(() => ({ sendMessage: vi.fn(), setReaction: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    TeamsIc3Session: (await import('./mock-ic3-session')).mockIc3Session(native),
}));
const tenantId = '00000000-0000-0000-0000-000000000010';
const objectId = '00000000-0000-0000-0000-000000000001';
const recipientId = '00000000-0000-0000-0000-000000000002';
function token(patch: Record<string, unknown> = {}): string {
    return `header.${Buffer.from(JSON.stringify({ aud: 'https://ic3.teams.office.com',
        exp: Math.floor(Date.now() / 1000) + 3600, oid: objectId, tid: tenantId, name: 'Fixture', ...patch,
    })).toString('base64url')}.signature`;
}
beforeEach(() => {
    native.sendMessage.mockReset().mockResolvedValue('123');
    native.setReaction.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected TypeScript HTTP request'); }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

import { Ic3DirectMessageClient } from '../../src/teams/ic3/ic3-direct-message';
const account = { tenantId, objectId };
const chatId = '19:source@unq.gbl.spaces';
function setup(patch: Partial<ConstructorParameters<typeof Ic3DirectMessageClient>[0]> = {}) {
    const acquireToken = vi.fn(async () => token());
    const client = new Ic3DirectMessageClient({ region: 'amer', expectedAccount: account, acquireToken, ...patch });
    return { client, acquireToken };
}
describe('IC3 send policy above the native primitive', () => {
    it('passes an explicit self target and HTML through the native boundary', async () => {
        const { client, acquireToken } = setup();
        await expect(client.send('48:notes', '<p>hello</p>')).resolves.toBe('123');
        expect(acquireToken).toHaveBeenCalledOnce();
        // The token acquireToken returned, not a fresh token(): its `exp` is
        // built from Date.now() and differs once a second boundary passes.
        const acquired = await acquireToken.mock.results[0].value;
        expect(native.sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            region: 'amer', userId: objectId, token: acquired, signal: expect.any(AbortSignal),
        }), { conversationId: '48:notes', threadRootId: undefined, content: { type: 'html', value: '<p>hello</p>' } });
        expect(fetch).not.toHaveBeenCalled();
    });
    it.each(['48:notes', chatId, '19:direct@thread.v2', '19:meeting@thread.v2'])(
        'requires fresh source access before every send to %s', async conversationId => {
            const { client } = setup();
            const verify = vi.fn(async () => { expect(native.sendMessage).not.toHaveBeenCalled(); });
            await client.sendToSourceChat(conversationId, 'reply', verify);
            expect(verify).toHaveBeenCalledOnce();
            expect(native.sendMessage.mock.calls[0][1].conversationId).toBe(conversationId);
        });
    it('preserves source conversation and thread root as separate fields', async () => {
        const { client } = setup();
        await client.sendToSourceChat(chatId, 'reply', async () => {}, undefined, '1790000000000');
        expect(native.sendMessage.mock.calls[0][1]).toMatchObject({
            conversationId: chatId, threadRootId: '1790000000000',
        });
    });
    it.each(['', 'abc', '123;messageid=456', '1'.repeat(21)])('rejects invalid root %s before credentials', async root => {
        const { client, acquireToken } = setup();
        await expect(client.sendToSourceChat(chatId, 'reply', async () => {}, undefined, root))
            .rejects.toMatchObject({ outcome: 'not-attempted' });
        expect(acquireToken).not.toHaveBeenCalled();
        expect(native.sendMessage).not.toHaveBeenCalled();
    });
    it('rejects self threading and unpinned sources', async () => {
        const { client, acquireToken } = setup();
        await expect(client.sendToSourceChat('48:notes', 'reply', async () => {}, undefined, '123')).rejects.toMatchObject({ code: 'invalid-target' });
        const unpinned = setup({ expectedAccount: undefined });
        await expect(unpinned.client.sendToSourceChat(chatId, 'reply', async () => {})).rejects.toMatchObject({ code: 'authentication' });
        expect(acquireToken).not.toHaveBeenCalled();
        expect(unpinned.acquireToken).not.toHaveBeenCalled();
    });
    it('checks credential identity before source verification', async () => {
        const verify = vi.fn(async () => {});
        const { client } = setup({ acquireToken: async () => token({ oid: recipientId }) });
        await expect(client.sendToSourceChat(chatId, 'reply', verify)).rejects.toMatchObject({ code: 'authentication' });
        expect(verify).not.toHaveBeenCalled();
        expect(native.sendMessage).not.toHaveBeenCalled();
    });
    it('fails closed when access is revoked between chunks', async () => {
        const { client } = setup();
        const verify = vi.fn(async () => {}).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('private'));
        await client.sendToSourceChat(chatId, 'first', verify);
        await expect(client.sendToSourceChat(chatId, 'second', verify)).rejects.toMatchObject({ outcome: 'not-attempted' });
        expect(native.sendMessage).toHaveBeenCalledOnce();
    });
    it.each(['cancel', 'dispose', 'timeout'])('suppresses late verification after %s', async event => {
        vi.useFakeTimers();
        const { client } = setup();
        let finish!: () => void;
        const caller = new AbortController();
        const pending = client.sendToSourceChat(chatId, 'reply', () => new Promise(resolve => { finish = resolve; }), caller.signal);
        const failed = expect(pending).rejects.toMatchObject({ outcome: 'not-attempted' });
        await vi.advanceTimersByTimeAsync(0);
        if (event === 'cancel') caller.abort();
        else if (event === 'dispose') client.dispose();
        else await vi.advanceTimersByTimeAsync(70_001);
        await failed;
        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(native.sendMessage).not.toHaveBeenCalled();
    });
    it.each([401, 403, 429, 500])('does not replay native HTTP %s failures', async status => {
        native.sendMessage.mockRejectedValue(new NativeTeamsError(status === 429 ? 'RateLimited' : 'Authentication',
            status >= 500 ? 'Unknown' : 'Rejected', status, 2000));
        const { client } = setup();
        await expect(client.send('48:notes', 'hello')).rejects.toMatchObject({
            outcome: status >= 500 ? 'unknown' : 'rejected', retryAfterMs: 2000,
        });
        expect(native.sendMessage).toHaveBeenCalledOnce();
    });
    it.each([undefined])('rejects invalid/unset region %s before credentials', async region => {
        const { client, acquireToken } = setup({ region: region as 'amer' });
        await expect(client.send('48:notes', 'hello')).rejects.toMatchObject({ outcome: 'not-attempted' });
        expect(acquireToken).not.toHaveBeenCalled();
    });
    it.each(['', '  '])('rejects empty content before credentials', async text => {
        const { client, acquireToken } = setup();
        await expect(client.send('48:notes', text)).rejects.toMatchObject({ outcome: 'not-attempted' });
        expect(acquireToken).not.toHaveBeenCalled();
    });
    it.each([{ replyToId: '123' }, { mentions: [] }])('keeps unsupported send options above the primitive: %j', async options => {
        const { client, acquireToken } = setup();
        await expect(client.send('48:notes', 'hello', options)).rejects.toMatchObject({ code: 'unsupported' });
        expect(acquireToken).not.toHaveBeenCalled();
    });
    it.each([{ aud: 'wrong' }, { exp: 0 }, { oid: null }, { tid: recipientId }, { name: '' }])(
        'rejects invalid credentials %j before native send', async patch => {
            const { client } = setup({ acquireToken: async () => token(patch) });
            await expect(client.send('48:notes', 'hello')).rejects.toMatchObject({ code: 'authentication' });
            expect(native.sendMessage).not.toHaveBeenCalled();
        });
});

describe('IC3 credential and request lifetime', () => {
    it('renews cached caller credentials as they approach expiry', async () => {
        vi.useFakeTimers();
        const { client, acquireToken } = setup();
        await client.send('48:notes', 'first');
        await client.send('48:notes', 'second');
        expect(acquireToken).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(3_600_000);
        await client.send('48:notes', 'third');
        expect(acquireToken).toHaveBeenCalledTimes(2);
        expect(native.sendMessage).toHaveBeenCalledTimes(3);
    });
    it.each(['credential', 'request'])('bounds an uncooperative %s with the caller deadline', async stage => {
        vi.useFakeTimers();
        const { client } = setup({ acquireToken: () => stage === 'credential'
            ? new Promise(() => {}) : Promise.resolve(token()) });
        native.sendMessage.mockImplementation(() => new Promise(() => {}));
        const pending = client.send('48:notes', 'hello');
        const failed = expect(pending).rejects.toMatchObject({ code: 'timeout', outcome: stage === 'credential' ? 'not-attempted' : 'unknown' });
        await vi.advanceTimersByTimeAsync(10_001);
        await failed;
        expect(native.sendMessage).toHaveBeenCalledTimes(stage === 'credential' ? 0 : 1);
        if (stage === 'request') expect(native.sendMessage.mock.calls[0][0].signal.aborted).toBe(true);
    });
    it('retains preparation time for source access but bounds the subsequent write', async () => {
        vi.useFakeTimers();
        const { client } = setup();
        native.sendMessage.mockImplementation(() => new Promise(() => {}));
        const pending = client.sendToSourceChat(chatId, 'reply', () => new Promise(resolve => setTimeout(resolve, 59_000)));
        const failed = expect(pending).rejects.toMatchObject({ code: 'timeout', outcome: 'unknown' });
        await vi.advanceTimersByTimeAsync(58_999);
        expect(native.sendMessage).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(native.sendMessage).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(10_001);
        await failed;
    });
    it.each(['cancel', 'dispose'])('does not dispatch a late credential after %s', async event => {
        let finish!: (token: string) => void;
        const { client } = setup({ acquireToken: () => new Promise(resolve => { finish = resolve; }) });
        const caller = new AbortController();
        const pending = client.send('48:notes', 'hello', undefined, caller.signal);
        const failed = expect(pending).rejects.toMatchObject({ outcome: 'not-attempted' });
        if (event === 'cancel') caller.abort(); else client.dispose();
        await failed;
        finish(token());
        await Promise.resolve();
        expect(native.sendMessage).not.toHaveBeenCalled();
    });
});
