import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ instances: [] as any[] }));

vi.mock('../src/loader', async importOriginal => {
    const actual = await importOriginal<typeof import('../src/loader')>();
    class FakeNativeBot {
        generation = 1;
        cancelled: number[] = [];
        constructor(readonly options: unknown, readonly callback: (event: unknown) => Promise<void>) {
            state.instances.push(this);
        }
        async start() {}
        async stop() {}
        async send(_id: number, _jid: string, text: string) {
            if (text === 'fail') throw new Error('[messaging]{"code":"Connection","certainty":"NotAttempted"}');
            return 'sent';
        }
        async sendMedia(): Promise<string> { throw new Error('[whatsapp-media]size-limit'); }
        cancel(id: number) { this.cancelled.push(id); }
        getStatus() { return 'pairing'; }
        getNativeStatus() { return 'qr-pending'; }
        isConnected() { return false; }
        getLastQr() { return null; }
        getLastError() { return null; }
        getMirrorAccountKey() { return null; }
        dispose() {}
    }
    return { ...actual, loadNativeSdksAddon: () => ({ NativeWhatsAppBot: FakeNativeBot }) };
});

import { ImageDownloadError, WhatsAppBot, WhatsAppMediaError } from '../src/whatsapp-bot';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');

beforeEach(() => { state.instances.length = 0; });

describe('WhatsAppBot facade', () => {
    it('reports disconnected state before start and refuses writes', () => {
        const bot = new WhatsAppBot({ sessionDir: 'x', onMessage: async () => {} });
        expect(bot.provider).toBe('whatsapp');
        expect(bot.getStatus()).toBe('disconnected');
        expect(bot.isConnected()).toBe(false);
        expect(() => bot.send('a@g.us', 'hi')).toThrow(/Disconnected|disconnected/i);
    });

    it('maps native status and drops events from a stale generation', async () => {
        const statuses: string[] = [];
        const bot = new WhatsAppBot({ sessionDir: 'x', onMessage: async () => {}, onStatusChange: s => statuses.push(s) });
        await bot.start();
        const native = state.instances[0];
        expect(bot.getStatus()).toBe('pairing');
        expect(bot.getNativeStatus()).toBe('qr-pending');
        await native.callback({ generation: 1, kind: 'status', status: 'connected' });
        await native.callback({ generation: 0, kind: 'status', status: 'disconnected' });
        expect(statuses).toEqual(['connected']);
    });

    it('decodes native send failures into MessagingError', async () => {
        const bot = new WhatsAppBot({ sessionDir: 'x', onMessage: async () => {} });
        await bot.start();
        expect(await bot.send('a@g.us', 'ok')).toBe('sent');
        await expect(bot.send('a@g.us', 'fail')).rejects.toMatchObject({ code: 'Connection' });
    });

    it('maps native media errors and validates before start', async () => {
        const bot = new WhatsAppBot({ sessionDir: 'x', onMessage: async () => {} });
        const media = { bytes: png, filename: 'a.png', mimeType: 'image/png' };
        await expect(bot.sendMedia('a@g.us', media)).rejects.toMatchObject({ code: 'disconnected' });
        await expect(bot.sendMedia('a@g.us', { ...media, mimeType: 'image/jpeg' })).rejects.toBeInstanceOf(WhatsAppMediaError);
        await bot.start();
        await expect(bot.sendMedia('a@g.us', media)).rejects.toMatchObject({ code: 'size-limit' });
    });

    it('delivers inbound messages with lazy images and maps image errors', async () => {
        const received: any[] = [];
        const bot = new WhatsAppBot({ sessionDir: 'x', receiveImages: true, onMessage: async m => { received.push(m); } });
        await bot.start();
        const image = {
            mimeType: 'text/plain', cancel: () => {}, download: async () => png,
        };
        await state.instances[0].callback({
            generation: 1, kind: 'message',
            message: { chatJid: 'g@g.us', senderJid: 'g@g.us', fromMe: false, messageId: 'm', text: 't', images: [image] },
        });
        expect(received[0]).toMatchObject({ chatJid: 'g@g.us', messageId: 'm', text: 't' });
        const error = await received[0].images[0].download({ maxBytes: 100 }).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ImageDownloadError);
        expect(error.code).toBe('unsupported');
    });
});
