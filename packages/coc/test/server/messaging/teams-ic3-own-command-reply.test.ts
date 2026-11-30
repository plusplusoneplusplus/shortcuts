import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Ic3DirectMessageClient, TeamsOperationError } from '@plusplusoneplusplus/coc-connector/teams';
import { AuthError, MicrosoftTokenProvider, NativeTeamsError } from '@plusplusoneplusplus/coc-native';
import { sendTeamsIc3OwnCommandReply, type TeamsIc3OwnCommandSource } from '../../../src/server/messaging/teams-ic3-own-command-reply';
import { admitTeamsIc3OwnCommand } from '../../../src/server/messaging/teams-ic3-own-command-admission';
const nativeWrite = vi.hoisted(() => vi.fn());
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    TeamsIc3Session: (await import('../helpers/mock-ic3-session')).mockIc3Session({ sendMessage: nativeWrite, setReaction: nativeWrite }),
}));
function nativeFailure(status: number, retryAfterMs?: number): NativeTeamsError {
    return new NativeTeamsError(status === 401 ? 'Authentication' : status === 403 ? 'Permission'
        : status === 429 ? 'RateLimited' : 'Network',
        status >= 500 || status === 408 ? 'Unknown' : 'Rejected', status, retryAfterMs);
}


const source: TeamsIc3OwnCommandSource = {
    account: { tenantId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222' },
    chatId: '19:fixture@thread.v2', region: 'amer', verifyAccess: vi.fn(async () => {}),
    replyTo: { kind: 'quote', messageId: '1790000000000', text: '@coc explain this' },
};
const id = 'ic3-command-fixture';

describe('IC3 command reply through existing Teams clients', () => {
    const write = nativeWrite;
    beforeEach(() => {
        vi.mocked(source.verifyAccess).mockReset().mockResolvedValue(undefined);
        write.mockReset().mockResolvedValue('12345');
        const accessToken = 'header.' + Buffer.from(JSON.stringify({
            aud: 'https://ic3.teams.office.com', tid: source.account.tenantId, oid: source.account.userId,
            exp: Math.floor(Date.now() / 1000) + 3600, name: 'Fixture User',
        })).toString('base64url') + '.signature';
        vi.spyOn(MicrosoftTokenProvider.prototype, 'getToken').mockResolvedValue({
            accessToken, tokenType: 'Bearer', expiresAt: Math.floor(Date.now() / 1000) + 3600,
            source: 'azure-cli', target: 'https://ic3.teams.office.com',
            account: { id: 'fixture-account', tenant: source.account.tenantId },
        });
    });
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

    it.each(['19:direct@unq.gbl.spaces', '19:direct@thread.v2', '19:group@thread.v2'])(
        'threads every answer part under the originating direct/group message: %s', async chatId => {
            await sendTeamsIc3OwnCommandReply({
                ...source, chatId, replyTo: { ...source.replyTo, kind: 'thread' },
            }, id, 'answer\n'.repeat(5000), new AbortController().signal);
            expect(write.mock.calls.length).toBeGreaterThan(1);
            for (const [url, init] of write.mock.calls) {
                expect(init).toMatchObject({ conversationId: chatId, threadRootId: '1790000000000' });
                const body = init;
                expect(body.conversationId).toBe(chatId);
                expect(body.content.value).not.toContain('<blockquote');
                expect(body.content.value).toContain('CoC');
                expect(Buffer.byteLength(body.content.value)).toBeLessThanOrEqual(20_000);
            }
        },
    );

    it('replies within the existing root when the mention is already a thread reply', async () => {
        await sendTeamsIc3OwnCommandReply({
            ...source, replyTo: { ...source.replyTo, kind: 'thread', rootMessageId: '1780000000000' },
        }, id, 'answer', new AbortController().signal);
        expect(write.mock.calls[0][1].threadRootId).toBe('1780000000000');
        expect(write.mock.calls[0][1].threadRootId).not.toBe('1790000000000');
    });

    it.each(['48:notes', '19:meeting_fixture@thread.v2', '19:opaque-meeting@thread.v2'])(
        'keeps native quoted replies for self/meeting sources: %s', async chatId => {
            await sendTeamsIc3OwnCommandReply({
                ...source, chatId, replyTo: { ...source.replyTo, rootMessageId: '1780000000000' },
            }, id, 'answer', new AbortController().signal);
            expect(write.mock.calls[0][1]).toMatchObject({ conversationId: chatId, threadRootId: undefined });
            expect(write.mock.calls[0][1].content.value)
                .toContain('itemid="1790000000000"');
        },
    );

    it('retains the exact thread route across a definitive retry without fallback', async () => {
        vi.useFakeTimers();
        write.mockRejectedValueOnce(nativeFailure(401));
        const sending = sendTeamsIc3OwnCommandReply({
            ...source, replyTo: { ...source.replyTo, kind: 'thread', rootMessageId: '1780000000000' },
        }, id, 'answer', new AbortController().signal);
        await vi.advanceTimersByTimeAsync(1000);
        await sending;
        expect(write).toHaveBeenCalledTimes(2);
        expect(write.mock.calls[0][1]).toEqual(write.mock.calls[1][1]);
        expect(write.mock.calls[0][1].threadRootId).toBe('1780000000000');
        expect(source.verifyAccess).toHaveBeenCalledTimes(2);
    });

    it('does not fall back to a flat post or quote after an uncertain threaded send', async () => {
        write.mockRejectedValueOnce(new NativeTeamsError('Network', 'Unknown'));
        await expect(sendTeamsIc3OwnCommandReply({
            ...source, replyTo: { ...source.replyTo, kind: 'thread' },
        }, id, 'answer\n'.repeat(5000), new AbortController().signal)).rejects.toMatchObject({ outcome: 'unknown' });
        expect(write).toHaveBeenCalledOnce();
    });

    it.each(['', 'root', '123;messageid=456'])('rejects invalid existing root %s without sending', async rootMessageId => {
        await expect(sendTeamsIc3OwnCommandReply({
            ...source, replyTo: { ...source.replyTo, kind: 'thread', rootMessageId },
        }, id, 'answer', new AbortController().signal)).rejects.toThrow('original message ID and text');
        expect(write).not.toHaveBeenCalled();
    });

    it('refreshes authentication and rechecks the source after a definitive HTTP 401', async () => {
        vi.useFakeTimers();
        const clear = vi.spyOn(Ic3DirectMessageClient.prototype, 'clearCredential');
        write.mockRejectedValueOnce(nativeFailure(401));
        const sending = sendTeamsIc3OwnCommandReply(source, id, 'answer', new AbortController().signal);
        await vi.advanceTimersByTimeAsync(1000);
        await sending;
        expect(write).toHaveBeenCalledTimes(2);
        expect(MicrosoftTokenProvider.prototype.getToken).toHaveBeenCalledTimes(2);
        expect(vi.mocked(MicrosoftTokenProvider.prototype.getToken).mock.calls[1][0]).toMatchObject({ forceRefresh: true });
        expect(source.verifyAccess).toHaveBeenCalledTimes(2);
        expect(clear).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('retries a transient credential failure without repeating the Ask job', async () => {
        vi.useFakeTimers();
        vi.mocked(MicrosoftTokenProvider.prototype.getToken).mockRejectedValueOnce(new AuthError('TimedOut'));
        const sending = sendTeamsIc3OwnCommandReply(source, id, 'answer', new AbortController().signal);
        await vi.advanceTimersByTimeAsync(1000);
        await sending;
        expect(write).toHaveBeenCalledOnce();
        expect(MicrosoftTokenProvider.prototype.getToken).toHaveBeenCalledTimes(2);
    });

    it('retries a known transient native source-read failure before dispatch', async () => {
        vi.useFakeTimers();
        vi.mocked(source.verifyAccess).mockRejectedValueOnce(new NativeTeamsError('Network'));
        const sending = sendTeamsIc3OwnCommandReply(source, id, 'answer', new AbortController().signal);
        await vi.advanceTimersByTimeAsync(1000);
        await sending;
        expect(source.verifyAccess).toHaveBeenCalledTimes(2);
        expect(write).toHaveBeenCalledOnce();
    });

    it('retries a positively identified pre-dispatch timeout', async () => {
        vi.useFakeTimers();
        const send = vi.spyOn(Ic3DirectMessageClient.prototype, 'sendToSourceChat');
        send.mockRejectedValueOnce(new TeamsOperationError('Timeout', 'ic3', 'timeout', 'not-attempted', undefined, true));
        const sending = sendTeamsIc3OwnCommandReply(source, id, 'answer', new AbortController().signal);
        await vi.advanceTimersByTimeAsync(1000);
        await sending;
        expect(send).toHaveBeenCalledTimes(2);
        expect(write).toHaveBeenCalledOnce();
    });

    it('retains the source account pin when refreshing credentials for a retry', async () => {
        vi.useFakeTimers();
        const good = await vi.mocked(MicrosoftTokenProvider.prototype.getToken).getMockImplementation()!();
        const claims = JSON.parse(Buffer.from(good.accessToken.split('.')[1], 'base64url').toString('utf8'));
        claims.oid = source.account.tenantId;
        vi.mocked(MicrosoftTokenProvider.prototype.getToken)
            .mockResolvedValueOnce(good).mockResolvedValueOnce({
                ...good, accessToken: `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`,
            });
        write.mockRejectedValueOnce(nativeFailure(401));
        const sending = sendTeamsIc3OwnCommandReply(source, id, 'answer', new AbortController().signal);
        const failed = expect(sending).rejects.toMatchObject({ code: 'authentication', retryable: false });
        await vi.advanceTimersByTimeAsync(1000);
        await failed;
        expect(write).toHaveBeenCalledOnce();
        expect(source.verifyAccess).toHaveBeenCalledOnce();
    });

    it('does not retry a malformed success response with uncertain delivery', async () => {
        write.mockRejectedValueOnce(new NativeTeamsError('Protocol', 'Unknown'));
        await expect(sendTeamsIc3OwnCommandReply(source, id, 'answer', new AbortController().signal))
            .rejects.toMatchObject({ code: 'protocol', outcome: 'unknown' });
        expect(write).toHaveBeenCalledOnce();
    });

    it('honors Retry-After and retries only the failed chunk, not a confirmed prefix', async () => {
        vi.useFakeTimers();
        write.mockResolvedValueOnce('12345')
            .mockRejectedValueOnce(nativeFailure(429, 5000));
        const sending = sendTeamsIc3OwnCommandReply(source, id, 'long answer\n'.repeat(4000), new AbortController().signal);
        await vi.advanceTimersByTimeAsync(4999);
        expect(write).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        await sending;
        const bodies = write.mock.calls.map(([, init]) => init.content.value);
        expect(bodies.filter(body => body === bodies[0])).toHaveLength(1);
        expect(bodies[1]).toBe(bodies[2]);
    });

    it('stops after three attempts with bounded exponential backoff', async () => {
        vi.useFakeTimers();
        write.mockRejectedValue(nativeFailure(401));
        const sending = sendTeamsIc3OwnCommandReply(source, id, 'answer', new AbortController().signal);
        const failed = expect(sending).rejects.toMatchObject({ outcome: 'rejected', retryable: true });
        await vi.advanceTimersByTimeAsync(3000);
        await failed;
        expect(write).toHaveBeenCalledTimes(3);
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each([403, 404, 408, 500])('never retries permanent or uncertain HTTP %s', async status => {
        write.mockRejectedValueOnce(nativeFailure(status));
        await expect(sendTeamsIc3OwnCommandReply(source, id, 'answer', new AbortController().signal)).rejects.toThrow();
        expect(write).toHaveBeenCalledOnce();
    });

    it.each(['AccountMismatch', 'AccessDenied', 'InvalidTokenResponse', 'CliUnavailable'] as const)(
        'never retries permanent native authentication failure %s', async code => {
            vi.mocked(MicrosoftTokenProvider.prototype.getToken).mockRejectedValueOnce(new AuthError(code));
            await expect(sendTeamsIc3OwnCommandReply(source, id, 'answer', new AbortController().signal)).rejects.toThrow();
            expect(MicrosoftTokenProvider.prototype.getToken).toHaveBeenCalledOnce();
            expect(write).not.toHaveBeenCalled();
        },
    );

    it('does not retry sooner than a Retry-After beyond the bounded wait allowance', async () => {
        write.mockRejectedValueOnce(nativeFailure(429, 120000));
        await expect(sendTeamsIc3OwnCommandReply(source, id, 'answer', new AbortController().signal)).rejects.toThrow();
        expect(write).toHaveBeenCalledOnce();
    });

    it('cancels retry backoff without a late send', async () => {
        vi.useFakeTimers();
        write.mockRejectedValueOnce(nativeFailure(401));
        const controller = new AbortController();
        const sending = sendTeamsIc3OwnCommandReply(source, id, 'answer', controller.signal);
        const failed = expect(sending).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(0);
        controller.abort();
        await failed;
        await vi.advanceTimersByTimeAsync(5000);
        expect(write).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('rejects unknown delivery even if a retry flag is mistakenly supplied', async () => {
        vi.spyOn(Ic3DirectMessageClient.prototype, 'sendToSourceChat').mockRejectedValueOnce(
            new TeamsOperationError('Unknown', 'ic3', 'timeout', 'unknown', undefined, true));
        await expect(sendTeamsIc3OwnCommandReply(source, id, 'answer', new AbortController().signal)).rejects.toThrow();
        expect(Ic3DirectMessageClient.prototype.sendToSourceChat).toHaveBeenCalledOnce();
    });

    it.each(['19:fixture@thread.v2', '19:fixture@unq.gbl.spaces', '19:meeting_fixture@thread.v2'])(
        'posts safe attributed HTML to the exact source chat through IC3 only: %s', async chatId => {
        const dispose = vi.spyOn(Ic3DirectMessageClient.prototype, 'dispose');
        const signal = new AbortController().signal;
        await sendTeamsIc3OwnCommandReply({ ...source, chatId }, id, 'Answer **bold** <script>unsafe</script>', signal);
        expect(write).toHaveBeenCalledOnce();
        const [url, init] = write.mock.calls[0];
        expect(init.conversationId).toBe(chatId);
        const body = init;
        expect(body.conversationId).toBe(chatId);
        expect(body.content.type).toBe('html');
        expect(body.content.value).toContain('CoC');
        expect(body.content.value).toContain('<strong>bold</strong>');
        expect(body.content.value).not.toContain('<script>');
        expect(body.content.value.startsWith('<blockquote itemscope="" itemtype="http://schema.skype.com/Reply" itemid="1790000000000">')).toBe(true);
        expect(body.content.value).toContain('<p>@coc explain this</p></blockquote>');
        expect(source.verifyAccess).toHaveBeenCalledWith(expect.any(AbortSignal));
        expect(dispose).toHaveBeenCalledOnce();
    });

    it('uses the existing explicit IC3 self sender for the self stream', async () => {
        const send = vi.spyOn(Ic3DirectMessageClient.prototype, 'sendToSourceChat');
        const dispose = vi.spyOn(Ic3DirectMessageClient.prototype, 'dispose');
        const signal = new AbortController().signal;
        await sendTeamsIc3OwnCommandReply({ ...source, chatId: '48:notes' }, id, '@coc answer text', signal);
        expect(send).toHaveBeenCalledExactlyOnceWith('48:notes', expect.stringContaining('CoC'), source.verifyAccess, signal);
        expect(send.mock.calls[0][1]).not.toMatch(/^@coc/);
        const timestamp = new Date().toISOString();
        expect(admitTeamsIc3OwnCommand({ account: source.account, chat: { chatId: '48:notes', kind: 'self' } }, {
            chatId: '48:notes', messageId: 'sent', createdAt: timestamp, modifiedAt: timestamp,
            authorKind: 'user', authorId: source.account.userId, deleted: false,
            text: '@coc answer text', untrustedHtml: send.mock.calls[0][1],
            textTruncated: false, htmlTruncated: false,
        })).toMatchObject({ kind: 'ignored', reason: 'not-command' });
        expect(write.mock.calls[0][1].conversationId).toBe('48:notes');
        expect(dispose).toHaveBeenCalledOnce();
    });

    it('splits long answers with the shared Teams formatter and sends all parts in order', async () => {
        await sendTeamsIc3OwnCommandReply(source, id, 'line of answer\n'.repeat(4000), new AbortController().signal);
        expect(write.mock.calls.length).toBeGreaterThan(1);
        for (const [index, [, init]] of write.mock.calls.entries()) {
            const body = init.content.value;
            expect(Buffer.byteLength(body)).toBeLessThanOrEqual(20_000);
            expect(body).toContain(`Part ${index + 1}/${write.mock.calls.length}`);
            expect(body).toContain('itemid="1790000000000"');
        }
    });

    it('escapes and bounds the original message preview without copying untrusted HTML', async () => {
        await sendTeamsIc3OwnCommandReply({
            ...source, replyTo: { kind: 'quote', messageId: '1790000000001', text: '@coc <script>&"\n' + '\u{1f600}'.repeat(400) },
        }, id, 'answer\n'.repeat(5000), new AbortController().signal);
        for (const [, init] of write.mock.calls) {
            const html = init.content.value;
            expect(Buffer.byteLength(html)).toBeLessThanOrEqual(20_000);
            expect(html).toContain('itemid="1790000000001"');
            expect(html).toContain('&lt;script&gt;&amp;&quot;');
            expect(html).not.toContain('<script>');
            expect(html).toContain('...</p></blockquote>');
            expect(html.match(/\u{1f600}/gu)).toHaveLength(184);
            expect(html).not.toContain('\ufffd');
        }
    });

    it.each(['', 'root', '123" onclick="bad', '1'.repeat(21)])(
        'rejects invalid reply message ID %s before authentication or dispatch', async messageId => {
            await expect(sendTeamsIc3OwnCommandReply({
                ...source, replyTo: { ...source.replyTo, messageId },
            }, id, 'answer', new AbortController().signal)).rejects.toThrow('original message ID and text');
            expect(MicrosoftTokenProvider.prototype.getToken).not.toHaveBeenCalled();
            expect(write).not.toHaveBeenCalled();
        },
    );

    it('rejects a missing original message preview without posting an unlinked answer', async () => {
        await expect(sendTeamsIc3OwnCommandReply({
            ...source, replyTo: { ...source.replyTo, text: ' ' },
        }, id, 'answer', new AbortController().signal)).rejects.toThrow('original message ID and text');
        expect(write).not.toHaveBeenCalled();
    });

    it('stops on an uncertain send without replay, fallback or later chunks', async () => {
        const dispose = vi.spyOn(Ic3DirectMessageClient.prototype, 'dispose');
        write.mockRejectedValueOnce(new NativeTeamsError('Network', 'Unknown'));
        await expect(sendTeamsIc3OwnCommandReply(source, id, 'long answer\n'.repeat(4000), new AbortController().signal))
            .rejects.toMatchObject({ backend: 'ic3', outcome: 'unknown' });
        expect(write).toHaveBeenCalledOnce();
        expect(dispose).toHaveBeenCalledOnce();
    });

    it('rejects revoked source access without dispatch and disposes credentials', async () => {
        const dispose = vi.spyOn(Ic3DirectMessageClient.prototype, 'dispose');
        vi.mocked(source.verifyAccess).mockRejectedValueOnce(new Error('Source access denied'));
        await expect(sendTeamsIc3OwnCommandReply(source, id, 'answer', new AbortController().signal)).rejects.toThrow();
        expect(write).not.toHaveBeenCalled();
        expect(dispose).toHaveBeenCalledOnce();
    });

    it('does not authenticate or send when already cancelled', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(sendTeamsIc3OwnCommandReply(source, id, 'answer', controller.signal)).rejects.toThrow();
        expect(MicrosoftTokenProvider.prototype.getToken).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
    });
});
