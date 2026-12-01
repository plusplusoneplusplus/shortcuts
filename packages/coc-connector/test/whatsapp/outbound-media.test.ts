import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    WhatsAppBot, WhatsAppMediaError, WHATSAPP_MEDIA_MAX_BYTES, validateWhatsAppMedia,
    type WhatsAppOutboundMedia,
} from '../../src/whatsapp';
import { MessagingError } from '@plusplusoneplusplus/coc-native';
import { instances } from './native-fixture';
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
    const { nativeStub, instances } = await import('./native-fixture');
    return { ...actual, WhatsAppConnector: vi.fn(function(options) {
        const stub = nativeStub(options); instances.push(stub); return stub;
    }) };
});

describe('WhatsApp outbound media (stub transport)', () => {
    let bot: WhatsAppBot;
    let native: ReturnType<typeof import('./native-fixture').nativeStub>;
    let onMessage: ReturnType<typeof vi.fn>;
    const document: WhatsAppOutboundMedia = {
        bytes: Buffer.from('synthetic document'),
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        caption: 'Attachment caption',
    };

    beforeEach(async () => {
        onMessage = vi.fn().mockResolvedValue(undefined);
        instances.length = 0;
        bot = new WhatsAppBot({ sessionDir: 'synthetic-session', onMessage, printQR: false });
        await bot.start();
        native = instances[0];
    });

    afterEach(async () => {
        await bot.stop();
        vi.useRealTimers();
        vi.clearAllMocks();
    });

    it.each([
        ['image/png', 'capture.png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])],
        ['image/jpeg', 'capture.jpg', Buffer.from([255, 216, 255])],
        ['image/gif', 'capture.gif', Buffer.from('GIF89a')],
        ['image/webp', 'capture.webp', Buffer.from('RIFF0000WEBP')],
    ])('sends %s as a native image preserving bytes and metadata', async (mimeType, filename, bytes) => {
        expect(await bot.sendMedia('group@g.us', { bytes, filename, mimeType, caption: 'Capture' })).toBe('media-id');
        expect(native.sendMedia).toHaveBeenCalledExactlyOnceWith('group@g.us', {
            bytes, mimeType, filename, caption: 'Capture',
        }, undefined, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    });

    it.each(['application/pdf', 'application/octet-stream', 'audio/mpeg', 'video/mp4', 'image/svg+xml', 'text/plain'])(
        'sends %s as a document without special audio/video handling', async mimeType => {
            await bot.sendMedia('group@g.us', { ...document, mimeType });
            expect(native.sendMedia).toHaveBeenCalledExactlyOnceWith('group@g.us', {
                ...document, mimeType,
            }, undefined, expect.objectContaining({ signal: expect.any(AbortSignal) }));
        },
    );

    it('allows an absent or empty caption and normalizes MIME case', async () => {
        await bot.sendMedia('group@g.us', { ...document, caption: undefined, mimeType: 'APPLICATION/PDF' });
        expect(vi.mocked(native.sendMedia).mock.calls[0][1]).toEqual({
            bytes: document.bytes, mimeType: 'application/pdf', filename: document.filename,
        });
        await bot.sendMedia('group@g.us', { ...document, caption: '' });
        expect(vi.mocked(native.sendMedia).mock.calls[1][1]).toHaveProperty('caption', '');
    });

    it('passes quote IDs to Rust for text, inbound and media receipts without retaining provider bodies', async () => {
        for (const replyToId of ['text-id', 'incoming-id', 'media-id', 'missing-id']) {
            await bot.sendMedia('group@g.us', document, { replyToId });
            expect(native.sendMedia).toHaveBeenLastCalledWith('group@g.us', document, { replyToId }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
        }
    });

    it.each([
        { bytes: Buffer.alloc(0) },
        { bytes: 'not a buffer' },
        { mimeType: '' },
        { mimeType: 'unsupported' },
        { mimeType: 'text/plain; charset=utf-8' },
        { mimeType: 'application/pdf\n' },
        { filename: '' },
        { filename: '../report.pdf' },
        { filename: 'folder\\report.pdf' },
        { filename: 'report\n.pdf' },
        { caption: 42 },
        { mimeType: 'image/png' },
        { mimeType: 'image/jpeg' },
        { mimeType: 'image/gif' },
        { mimeType: 'image/webp' },
    ])('rejects invalid attachments before transport: %j', async overrides => {
        await expect(bot.sendMedia('group@g.us', { ...document, ...overrides } as WhatsAppOutboundMedia))
            .rejects.toMatchObject({ name: 'WhatsAppMediaError', code: 'invalid', outcome: 'not-attempted' });
        expect(native.sendMedia).not.toHaveBeenCalled();
    });

    it('rejects oversized decoded bytes but accepts the exact 10 MiB limit', async () => {
        await expect(bot.sendMedia('group@g.us', { ...document, bytes: Buffer.alloc(WHATSAPP_MEDIA_MAX_BYTES + 1) }))
            .rejects.toMatchObject({ code: 'size-limit', outcome: 'not-attempted' });
        expect(native.sendMedia).not.toHaveBeenCalled();
        await bot.sendMedia('group@g.us', { ...document, bytes: Buffer.alloc(WHATSAPP_MEDIA_MAX_BYTES) });
        expect(native.sendMedia).toHaveBeenCalledOnce();
    });

    it('validates synchronously without network, timers or mutating decoded bytes', () => {
        vi.useFakeTimers();
        const original = Buffer.from(document.bytes);
        expect(validateWhatsAppMedia(document)).toBeUndefined();
        expect(document.bytes.equals(original)).toBe(true);
        expect(native.sendMedia).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        expect(() => validateWhatsAppMedia({ ...document, mimeType: 'image/png' })).toThrow(WhatsAppMediaError);
        try {
            validateWhatsAppMedia({ ...document, bytes: Buffer.alloc(0) });
        } catch (error) {
            expect(error).toMatchObject({ code: 'invalid', outcome: 'not-attempted' });
        }
        expect(() => validateWhatsAppMedia({ ...document, bytes: Buffer.alloc(WHATSAPP_MEDIA_MAX_BYTES + 1) }))
            .toThrow(WhatsAppMediaError);
    });

    it.each(['before-start', 'closed-socket', 'stopped'])('rejects disconnected media sends (%s)', async state => {
        if (state === 'before-start') {
            bot = new WhatsAppBot({ sessionDir: 'synthetic-session', onMessage, printQR: false });
        } else if (state === 'closed-socket') {
            native.options.onStatusChange?.('disconnected');
        } else {
            await bot.stop();
        }
        await expect(bot.sendMedia('group@g.us', document))
            .rejects.toMatchObject({ code: 'disconnected', outcome: 'not-attempted' });
        expect(native.sendMedia).not.toHaveBeenCalled();
    });

    it('preserves safe native failure and delivery evidence without retry', async () => {
        const failure = new MessagingError('Send', 'Unknown', true, 500);
        native.sendMedia.mockRejectedValueOnce(failure);
        await expect(bot.sendMedia('group@g.us', document)).rejects.toBe(failure);
        expect(failure.retryable).toBe(false);
        expect(failure.retryAfterMs).toBeUndefined();
        expect(native.sendMedia).toHaveBeenCalledOnce();
        expect(bot.isConnected()).toBe(true);
    });

    it('passes a per-request signal without stopping the shared connector', async () => {
        const controller = new AbortController();
        const request = { signal: controller.signal, timeoutMs: 500 };
        await bot.sendMedia('group@g.us', document, undefined, request);
        expect(native.sendMedia).toHaveBeenCalledWith('group@g.us', document, undefined, expect.objectContaining({ timeoutMs: 500, signal: expect.any(AbortSignal) }));
        const signal = native.sendMedia.mock.calls[0][3].signal;
        controller.abort();
        expect(signal.aborted).toBe(true);
        expect(native.stop).not.toHaveBeenCalled();
    });
});
