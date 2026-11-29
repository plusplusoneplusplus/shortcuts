import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeTeamsError } from '@plusplusoneplusplus/coc-native';
const native = vi.hoisted(() => ({ sendTeamsIc3Message: vi.fn(), setTeamsIc3Reaction: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(), ...native,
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
    native.sendTeamsIc3Message.mockReset().mockResolvedValue('123');
    native.setTeamsIc3Reaction.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected TypeScript HTTP request'); }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

import { Ic3ReactionClient } from '../../src/teams/ic3/ic3-reaction';
function setup(patch: Partial<ConstructorParameters<typeof Ic3ReactionClient>[0]> = {}) {
    const acquireToken = vi.fn(async () => token());
    const client = new Ic3ReactionClient({ region: 'amer', expectedAccount: { tenantId, objectId }, acquireToken, ...patch });
    return { client, acquireToken };
}
describe('IC3 reaction policy', () => {
    it.each(['48:notes', '19:direct@unq.gbl.spaces', '19:group@thread.v2'])(
        'acknowledges exact source %s with Eyes', async conversationId => {
            const { client } = setup();
            await client.acknowledgeSourceMessage(conversationId, 'message/id');
            expect(native.setTeamsIc3Reaction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
                region: 'amer', userId: objectId,
            }), { conversationId, messageId: 'message/id', reaction: '1f440_eyes' });
            expect(fetch).not.toHaveBeenCalled();
        });
    it.each([['eyes', '1f440_eyes'], ['checkmark', '2714_heavycheckmark'], ['crossmark', '274c_crossmark']] as const)(
        'maps caller-selected %s to its protocol key', async (reaction, key) => {
            const { client } = setup();
            await client.reactToSourceMessage('48:notes', '123', reaction);
            expect(native.setTeamsIc3Reaction.mock.calls[0][1].reaction).toBe(key);
        });
    it('preserves exact channel Like target', async () => {
        const { client } = setup();
        await client.reactToChannelMessage({ channelId: 'channel', messageId: 'reply/id', text: '' });
        expect(native.setTeamsIc3Reaction.mock.calls[0][1]).toEqual({
            conversationId: 'channel', messageId: 'reply/id', reaction: 'like',
        });
    });
    it('requires source identity before acknowledging', async () => {
        const { client, acquireToken } = setup({ expectedAccount: undefined });
        await expect(client.acknowledgeSourceMessage('48:notes', '123')).rejects.toMatchObject({ code: 'authentication' });
        expect(acquireToken).not.toHaveBeenCalled();
        expect(native.setTeamsIc3Reaction).not.toHaveBeenCalled();
    });
    it('checks pinned credentials before native reaction', async () => {
        const { client } = setup({ acquireToken: async () => token({ oid: recipientId }) });
        await expect(client.acknowledgeSourceMessage('48:notes', '123')).rejects.toMatchObject({ code: 'authentication' });
        expect(native.setTeamsIc3Reaction).not.toHaveBeenCalled();
    });
    it.each(['19:channel@thread.tacv2', '../unsafe', '48:notifications'])(
        'rejects unsupported source %s before credentials', async target => {
            const { client, acquireToken } = setup();
            await expect(client.acknowledgeSourceMessage(target, '123')).rejects.toMatchObject({ code: 'invalid-target' });
            expect(acquireToken).not.toHaveBeenCalled();
        });
    it.each([401, 429])('retries only definite retryable acknowledgment failures: %s', async status => {
        vi.useFakeTimers();
        native.setTeamsIc3Reaction.mockRejectedValueOnce(new NativeTeamsError(
            status === 401 ? 'Authentication' : 'RateLimited', 'Rejected', status, 2000));
        const { client, acquireToken } = setup();
        const pending = client.acknowledgeSourceMessage('48:notes', '123');
        await vi.advanceTimersByTimeAsync(1999);
        expect(native.setTeamsIc3Reaction).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        await pending;
        expect(native.setTeamsIc3Reaction).toHaveBeenCalledTimes(2);
        expect(acquireToken).toHaveBeenCalledTimes(2);
    });
    it('caps acknowledgment attempts at three', async () => {
        vi.useFakeTimers();
        native.setTeamsIc3Reaction.mockRejectedValue(new NativeTeamsError('RateLimited', 'Rejected', 429));
        const { client } = setup();
        const pending = client.acknowledgeSourceMessage('48:notes', '123');
        const failed = expect(pending).rejects.toMatchObject({ code: 'rate-limited' });
        await vi.advanceTimersByTimeAsync(10_000);
        await failed;
        expect(native.setTeamsIc3Reaction).toHaveBeenCalledTimes(3);
    });
    it.each([403, 404, 408, 500])('does not retry rejected or unknown acknowledgment %s', async status => {
        native.setTeamsIc3Reaction.mockRejectedValue(new NativeTeamsError('Network', status >= 500 || status === 408 ? 'Unknown' : 'Rejected', status));
        const { client } = setup();
        await expect(client.acknowledgeSourceMessage('48:notes', '123')).rejects.toMatchObject({ outcome: status >= 500 || status === 408 ? 'unknown' : 'rejected' });
        expect(native.setTeamsIc3Reaction).toHaveBeenCalledOnce();
    });
    it('does not retry ordinary result reactions', async () => {
        native.setTeamsIc3Reaction.mockRejectedValue(new NativeTeamsError('RateLimited', 'Rejected', 429));
        const { client } = setup();
        await expect(client.reactToSourceMessage('48:notes', '123', 'checkmark')).rejects.toMatchObject({ code: 'rate-limited' });
        expect(native.setTeamsIc3Reaction).toHaveBeenCalledOnce();
    });
    it('cancels acknowledgment backoff on disposal', async () => {
        vi.useFakeTimers();
        native.setTeamsIc3Reaction.mockRejectedValue(new NativeTeamsError('RateLimited', 'Rejected', 429));
        const { client } = setup();
        const pending = client.acknowledgeSourceMessage('48:notes', '123');
        const failed = expect(pending).rejects.toMatchObject({ outcome: 'not-attempted' });
        await vi.advanceTimersByTimeAsync(0);
        client.dispose();
        await failed;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(native.setTeamsIc3Reaction).toHaveBeenCalledOnce();
    });
});
