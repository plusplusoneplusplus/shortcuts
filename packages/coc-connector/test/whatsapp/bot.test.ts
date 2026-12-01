import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MessagingError, WhatsAppConnector } from '@plusplusoneplusplus/coc-native';
import type { MessagingInboundMessage } from '@plusplusoneplusplus/coc-native';
import { WhatsAppBot } from '../../src/whatsapp/bot';
import { instances, nativeStub } from './native-fixture';

vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
    const { nativeStub, instances } = await import('./native-fixture');
    return { ...actual, WhatsAppConnector: vi.fn(function(options) {
        const stub = nativeStub(options); instances.push(stub); return stub;
    }) };
});
const inbound = (overrides: Partial<MessagingInboundMessage> = {}): MessagingInboundMessage => ({
    conversationId: 'group@g.us', messageId: 'inbound', text: 'hello',
    raw: { chatJid: 'group@g.us', senderJid: 'group@g.us', participantJid: 'person@s.whatsapp.net', fromMe: true },
    ...overrides,
});
const setup = (options: Partial<ConstructorParameters<typeof WhatsAppBot>[0]> = {}) => {
    const onMessage = vi.fn().mockResolvedValue(undefined);
    const bot = new WhatsAppBot({ sessionDir: 'native-auth', printQR: false, onMessage, ...options });
    return { bot, onMessage };
};
beforeEach(() => { vi.clearAllMocks(); instances.length = 0; });

describe('native WhatsApp bot', () => {
    it('constructs lazily, delegates native storage/device/image options and disposes on stop', async () => {
        const { bot } = setup({ deviceName: 'CoC test', receiveImages: true });
        expect(WhatsAppConnector).not.toHaveBeenCalled();
        expect(bot.getStatus()).toBe('disconnected');
        expect(bot.getLastQR()).toBeNull();
        expect(bot.getLastError()).toBeNull();
        expect(bot.getMirrorAccountKey()).toBeUndefined();
        await bot.start();
        expect(instances[0].options).toMatchObject({ sessionDir: 'native-auth', deviceName: 'CoC test', receiveImages: true, printQr: false });
        expect(bot.isConnected()).toBe(true);
        expect(bot.getMirrorAccountKey()).toBe('opaque-account-pin');
        await bot.stop();
        expect(instances[0].stop).toHaveBeenCalledOnce();
        expect(instances[0].dispose).toHaveBeenCalledOnce();
        expect(bot.getMirrorAccountKey()).toBeUndefined();
        expect(bot.isConnected()).toBe(false);
    });

    it('maps QR, reconnect, busy and failure status without observer exceptions escaping', async () => {
        const onQR = vi.fn(() => { throw Error('private observer'); });
        const onStatusChange = vi.fn(() => { throw Error('private observer'); });
        const { bot } = setup({ onQR, onStatusChange });
        await bot.start();
        const events = instances[0].options;
        events.onPairing?.({ kind: 'other', code: 'ignored' });
        expect(onQR).not.toHaveBeenCalled();
        events.onPairing?.({ kind: 'qr', code: 'qr-code' });
        expect(bot.getStatus()).toBe('pairing');
        expect(bot.getNativeStatus()).toBe('qr-pending');
        expect(bot.getLastQR()).toBe('qr-code');
        expect(onQR).toHaveBeenCalledWith('qr-code');
        events.onStatusChange?.('connecting');
        expect(bot.getStatus()).toBe('connecting');
        events.onStatusChange?.('connected');
        expect(bot.getLastQR()).toBeNull();
        events.onStatusChange?.('busy');
        expect(bot.getStatus()).toBe('busy');
        expect(bot.getNativeStatus()).toBe('creating-group');
        events.onError?.(new MessagingError('Connection', 'Unknown'));
        expect(bot.getLastError()).toBe('Messaging operation failed: Connection (Unknown).');
        events.onStatusChange?.('connected');
        expect(bot.getLastError()).toBeNull();
        await bot.stop();
    });

    it('delegates text, quotes, mentions, groups and reactions with per-request cancellation', async () => {
        const { bot } = setup();
        await bot.start();
        const native = instances[0];
        const request = { signal: new AbortController().signal, timeoutMs: 1_000 };
        const options = { replyToId: 'quoted', mentions: [{ id: 'person', displayName: 'Person' }] };
        expect(await bot.send('group@g.us', 'hello', options, request)).toBe('text-id');
        expect(native.send).toHaveBeenCalledWith('group@g.us', 'hello', options, expect.objectContaining({ timeoutMs: 1_000, signal: expect.any(AbortSignal) }));
        await bot.react('group@g.us', 'inbound', '👍');
        expect(native.react).toHaveBeenCalledWith('group@g.us', 'inbound', '👍', expect.objectContaining({ timeoutMs: 5_000, signal: expect.any(AbortSignal) }));
        expect(await bot.listGroups(request)).toEqual([{ jid: 'group@g.us', name: 'Group' }]);
        expect(await bot.listTargets(request)).toEqual([{ id: 'group@g.us', name: 'Group' }]);
        expect(await bot.resolveTarget('New group', request)).toBe('created@g.us');
        expect(native.createGroup).toHaveBeenCalledWith('New group', expect.objectContaining({ timeoutMs: 1_000, signal: expect.any(AbortSignal) }));
        expect(bot.getNativeStatus()).toBe('connected');
        await bot.stop();
    });

    it.each(['send', 'createGroup'] as const)('preserves structured unknown %s failures without replay', async method => {
        const { bot } = setup();
        await bot.start();
        const failure = new MessagingError('Network', 'Unknown', true, 500);
        instances[0][method].mockRejectedValueOnce(failure);
        const result = method === 'send' ? bot.send('group@g.us', 'hello') : bot.createGroup('Group');
        await expect(result).rejects.toBe(failure);
        expect(failure.retryable).toBe(false);
        expect(failure.retryAfterMs).toBeUndefined();
        expect(instances[0][method]).toHaveBeenCalledOnce();
        await bot.stop();
    });

    it('projects typed chat/participant/own/quote metadata and keeps phone-typed own messages', async () => {
        const { bot, onMessage } = setup();
        await bot.start();
        await instances[0].options.onMessage(inbound({ replyToId: 'quote', senderName: 'Person' }));
        expect(onMessage).toHaveBeenCalledExactlyOnceWith({
            chatJid: 'group@g.us', senderJid: 'group@g.us', participantJid: 'person@s.whatsapp.net', fromMe: true,
            messageId: 'inbound', quotedMessageId: 'quote', senderName: 'Person', text: 'hello',
        });
        await bot.stop();
    });

    it.each([
        undefined, {}, { chatJid: 'other@g.us', senderJid: 'other@g.us', fromMe: true },
        { chatJid: 'group@g.us', senderJid: 'different', fromMe: true },
        { chatJid: 'group@g.us', senderJid: 'group@g.us', fromMe: 'true' },
    ])('rejects missing or inconsistent metadata: %j', async raw => {
        const { bot, onMessage } = setup(); await bot.start();
        await instances[0].options.onMessage(inbound({ raw }));
        expect(onMessage).not.toHaveBeenCalled(); await bot.stop();
    });

    it('normalizes nullable direct-chat participant metadata and rejects status broadcasts', async () => {
        const { bot, onMessage } = setup(); await bot.start();
        await instances[0].options.onMessage(inbound({ raw: { chatJid: 'group@g.us', senderJid: 'group@g.us', participantJid: null, fromMe: false } }));
        expect(onMessage.mock.calls[0][0]).toMatchObject({ fromMe: false, participantJid: undefined });
        await instances[0].options.onMessage(inbound({ conversationId: 'status@broadcast', raw: { chatJid: 'status@broadcast', senderJid: 'status@broadcast', fromMe: true } }));
        expect(onMessage).toHaveBeenCalledOnce(); await bot.stop();
    });

    it.each([false, true])('contains synchronous and asynchronous message observer failures (async=%s)', async asyncFailure => {
        const onMessage = vi.fn(() => { if (asyncFailure) return Promise.reject(Error('private')); throw Error('private'); });
        const { bot } = setup({ onMessage }); await bot.start();
        await expect(instances[0].options.onMessage(inbound())).resolves.toBeUndefined();
        await instances[0].options.onMessage(inbound({ messageId: 'next' }));
        expect(onMessage).toHaveBeenCalledTimes(2); await bot.stop();
    });

    it('revokes all old callbacks and images synchronously on stop and restart', async () => {
        const { bot, onMessage } = setup({ receiveImages: true }); await bot.start();
        const old = instances[0];
        const download = vi.fn().mockResolvedValue(Buffer.from('GIF89a'));
        await old.options.onMessage(inbound({ images: [{ mimeType: 'image/gif', download }] }));
        const image = onMessage.mock.calls[0][0].images[0];
        onMessage.mockClear();
        await bot.start();
        expect(old.stop).toHaveBeenCalledOnce(); expect(old.dispose).toHaveBeenCalledOnce();
        old.options.onPairing?.({ kind: 'qr', code: 'stale' });
        old.options.onStatusChange?.('disconnected');
        old.options.onError?.(new MessagingError('Network'));
        await old.options.onMessage(inbound());
        expect(onMessage).not.toHaveBeenCalled(); expect(bot.isConnected()).toBe(true);
        expect(bot.getLastQR()).toBeNull(); expect(bot.getLastError()).toBeNull();
        await expect(image.download({ maxBytes: 100 })).rejects.toMatchObject({ code: 'cancelled' });
        expect(download).not.toHaveBeenCalled(); await bot.stop();
    });

    it('waits for the old native store to close before restart and coalesces superseded starts', async () => {
        const { bot } = setup(); await bot.start();
        let finish!: () => void;
        instances[0].stop.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
        const first = bot.start();
        await vi.waitFor(() => expect(finish).toBeDefined());
        const second = bot.start();
        expect(instances).toHaveLength(1);
        finish(); await Promise.all([first, second]);
        expect(instances).toHaveLength(2);
        expect(instances[0].dispose).toHaveBeenCalledOnce(); await bot.stop();
    });

    it('stops during QR status observation without delivering the QR after revocation', async () => {
        let stopping: Promise<void> | undefined;
        const onQR = vi.fn();
        const { bot } = setup({ onQR, onStatusChange: status => { if (status === 'qr-pending') stopping = bot.stop(); } });
        await bot.start();
        instances[0].options.onPairing?.({ kind: 'qr', code: 'revoked' });
        await stopping;
        expect(onQR).not.toHaveBeenCalled(); expect(bot.getLastQR()).toBeNull();
    });
});

describe('native bot lifecycle regression coverage', () => {
    it('contains rejected async QR and status observers', async () => {
        const onQR = vi.fn(async () => { throw Error('private'); });
        const onStatusChange = vi.fn(async () => { throw Error('private'); });
        const { bot } = setup({ onQR, onStatusChange }); await bot.start();
        instances[0].options.onPairing?.({ kind: 'qr', code: 'qr' });
        await bot.stop();
        expect(onQR).toHaveBeenCalledOnce();
        expect(onStatusChange).toHaveBeenCalled();
    });

    it('projects constructor/start failures and releases resources for the next start', async () => {
        vi.mocked(WhatsAppConnector).mockImplementationOnce(function() { throw new MessagingError('Configuration'); });
        const { bot } = setup();
        await expect(bot.start()).rejects.toMatchObject({ code: 'Configuration' });
        expect(bot.getStatus()).toBe('disconnected');
        expect(bot.getLastError()).toContain('Configuration');
        vi.mocked(WhatsAppConnector).mockImplementationOnce(function(options) {
            const stub = nativeStub(options); instances.push(stub);
            stub.start.mockRejectedValueOnce(new MessagingError('Storage'));
            stub.stop.mockRejectedValueOnce(new MessagingError('Connection'));
            return stub as unknown as WhatsAppConnector;
        });
        await expect(bot.start()).rejects.toMatchObject({ code: 'Storage' });
        expect(instances[0].stop).toHaveBeenCalledOnce();
        expect(instances[0].dispose).toHaveBeenCalledOnce();
        expect(bot.getLastError()).toContain('Storage');
        await bot.start(); expect(bot.isConnected()).toBe(true); await bot.stop();
    });

    it('cancels pending startup before stop closes and disposes it once', async () => {
        vi.mocked(WhatsAppConnector).mockImplementationOnce(function(options) {
            const stub = nativeStub(options); instances.push(stub);
            stub.start.mockImplementationOnce(request => new Promise<void>((_, reject) => {
                request!.signal!.addEventListener('abort', () => reject(new MessagingError('Cancelled')), { once: true });
            }));
            return stub as unknown as WhatsAppConnector;
        });
        const { bot } = setup();
        const starting = bot.start();
        const rejection = expect(starting).rejects.toMatchObject({ code: 'Cancelled' });
        await vi.waitFor(() => expect(instances[0]?.start).toHaveBeenCalledOnce());
        await bot.stop(); await rejection;
        expect(instances[0].stop).toHaveBeenCalledOnce();
        expect(instances[0].dispose).toHaveBeenCalledOnce();
        expect(bot.getStatus()).toBe('disconnected');
    });

    it('does not let one account shutdown revoke another account callbacks or identity', async () => {
        const first = setup({ sessionDir: 'account-a' });
        const second = setup({ sessionDir: 'account-b' });
        await first.bot.start(); await second.bot.start();
        instances[0].getMirrorAccountKey.mockReturnValue('account-a-pin');
        instances[1].getMirrorAccountKey.mockReturnValue('account-b-pin');
        await first.bot.stop();
        expect(second.bot.getMirrorAccountKey()).toBe('account-b-pin');
        expect(instances[1].dispose).not.toHaveBeenCalled();
        await instances[1].options.onMessage(inbound());
        expect(second.onMessage).toHaveBeenCalledOnce();
        await second.bot.stop();
    });

    it.each([false, true])('keeps captionless images opt-in and lazy (enabled=%s)', async receiveImages => {
        const { bot, onMessage } = setup({ receiveImages }); await bot.start();
        const download = vi.fn().mockResolvedValue(Buffer.from('GIF89a'));
        await instances[0].options.onMessage(inbound({ text: '', images: [{ mimeType: 'image/gif', download }] }));
        expect(download).not.toHaveBeenCalled();
        expect(onMessage).toHaveBeenCalledTimes(receiveImages ? 1 : 0);
        if (receiveImages) expect(await onMessage.mock.calls[0][0].images[0].download({ maxBytes: 100 })).toEqual(Buffer.from('GIF89a'));
        await bot.stop();
    });
});

describe('bot request revocation', () => {
    it('revokes every accepted operation on stop before asynchronous native shutdown', async () => {
        const { bot } = setup(); await bot.start();
        const native = instances[0];
        await bot.send('group@g.us', 'hello');
        await bot.sendMedia('group@g.us', { bytes: Buffer.from('document'), filename: 'report.txt', mimeType: 'text/plain' });
        await bot.listGroups(); await bot.listTargets(); await bot.createGroup('Group');
        await bot.react('group@g.us', 'inbound', '👍');
        const signals = [native.send.mock.calls[0][3].signal, native.sendMedia.mock.calls[0][3].signal,
            native.listGroups.mock.calls[0][0].signal, native.listTargets.mock.calls[0][0].signal,
            native.createGroup.mock.calls[0][1].signal, native.react.mock.calls[0][3].signal];
        expect(signals.every(signal => !signal.aborted)).toBe(true);
        const stopping = bot.stop();
        expect(signals.every(signal => signal.aborted)).toBe(true);
        expect(native.stop).not.toHaveBeenCalled();
        await stopping;
        expect(native.dispose).toHaveBeenCalledOnce();
    });
});

describe('restart cleanup failures', () => {
    it('disposes failed shutdown, reports disconnection and does not open a second store', async () => {
        const { bot } = setup(); await bot.start();
        instances[0].stop.mockRejectedValueOnce(new MessagingError('Storage'));
        const restarting = bot.start();
        expect(bot.getStatus()).toBe('connecting');
        await expect(restarting).rejects.toMatchObject({ code: 'Storage' });
        expect(instances[0].dispose).toHaveBeenCalledOnce();
        expect(instances).toHaveLength(1);
        expect(bot.getStatus()).toBe('disconnected');
        expect(bot.getMirrorAccountKey()).toBeUndefined();
        expect(bot.getLastError()).toContain('Storage');
        await bot.stop();
    });
});
