import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessagingError } from '@plusplusoneplusplus/coc-native';
import { createNativeWhatsAppImage } from '../../src/whatsapp/inbound-image';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
describe('native WhatsApp image adapter', () => {
    afterEach(() => { vi.useRealTimers(); });

    it('downloads lazily through native limits and checks decoded signatures', async () => {
        const download = vi.fn().mockResolvedValue(png);
        const lifetime = new AbortController();
        const image = createNativeWhatsAppImage({ mimeType: 'IMAGE/PNG; charset=binary', download }, lifetime.signal);
        expect(download).not.toHaveBeenCalled();
        expect(image.mimeType).toBe('image/png');
        expect(await image.download({ maxBytes: png.length })).toEqual(png);
        expect(download).toHaveBeenCalledWith(expect.objectContaining({ maxBytes: png.length, timeoutMs: 30_000, signal: expect.any(AbortSignal) }));
        download.mockResolvedValueOnce(Buffer.from('not an image'));
        await expect(image.download({ maxBytes: 100 })).rejects.toMatchObject({ code: 'unsupported' });
        download.mockResolvedValueOnce(png);
        await expect(image.download({ maxBytes: 1 })).rejects.toMatchObject({ code: 'size-limit' });
    });

    it.each(['request', 'lifetime'] as const)('rejects an already cancelled %s before native acquisition', async kind => {
        const request = new AbortController();
        const lifetime = new AbortController();
        (kind === 'request' ? request : lifetime).abort();
        const download = vi.fn();
        const image = createNativeWhatsAppImage({ mimeType: 'image/png', download }, lifetime.signal);
        await expect(image.download({ maxBytes: 100, signal: request.signal })).rejects.toMatchObject({ code: 'cancelled' });
        expect(download).not.toHaveBeenCalled();
    });

    it('contains private native failures and leaves independent downloads usable', async () => {
        const download = vi.fn().mockRejectedValueOnce(new Error('secret media key and private URL')).mockResolvedValue(png);
        const image = createNativeWhatsAppImage({ mimeType: 'image/png', download }, new AbortController().signal);
        await expect(image.download({ maxBytes: 100 })).rejects.toThrow('Could not download the image. Send the image again.');
        expect(await image.download({ maxBytes: 100 })).toEqual(png);
    });

    it.each([
        ['SizeLimit', 'size-limit'], ['Unsupported', 'unsupported'], ['Timeout', 'timeout'],
        ['Cancelled', 'cancelled'], ['Permission', 'access-denied'], ['Network', 'download'],
    ] as const)('maps safe native %s errors to existing %s feedback', async (code, expected) => {
        const download = vi.fn().mockRejectedValue(new MessagingError(code));
        const image = createNativeWhatsAppImage({ mimeType: 'image/png', download }, new AbortController().signal);
        await expect(image.download({ maxBytes: 100 })).rejects.toMatchObject({ code: expected });
    });

    it('rejects unsupported media and invalid limits before native dispatch', async () => {
        const download = vi.fn();
        const lifetime = new AbortController();
        const image = createNativeWhatsAppImage({ mimeType: 'image/svg+xml', download }, lifetime.signal);
        await expect(image.download({ maxBytes: 100 })).rejects.toMatchObject({ code: 'unsupported' });
        await expect(image.download({ maxBytes: 0 })).rejects.toThrow(RangeError);
        expect(download).not.toHaveBeenCalled();
    });

    it.each(['request', 'lifetime', 'timeout'] as const)('cancels a stalled native acquisition on %s and cleans up its signal', async kind => {
        vi.useFakeTimers();
        const download = vi.fn().mockImplementation(() => new Promise<Buffer>(() => {}));
        const lifetime = new AbortController();
        const request = new AbortController();
        const image = createNativeWhatsAppImage({ mimeType: 'image/png', download }, lifetime.signal);
        const result = image.download({ maxBytes: 100, timeoutMs: 100, signal: request.signal });
        const rejection = expect(result).rejects.toMatchObject({ code: kind === 'timeout' ? 'timeout' : 'cancelled' });
        if (kind === 'request') request.abort();
        else if (kind === 'lifetime') lifetime.abort();
        else await vi.advanceTimersByTimeAsync(100);
        await rejection;
        expect(download.mock.calls[0][0].signal.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });
});
