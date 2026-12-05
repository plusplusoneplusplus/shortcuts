import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadNativeMessaging, MessagingError, WhatsAppConnector } from '../src/messaging';
import * as loader from '../src/loader';
import type * as Bindings from '../src/native-bindings';

const connectors: WhatsAppConnector[] = [];
const directories: string[] = [];
function fixture() {
    const dir = mkdtempSync(path.join(tmpdir(), 'coc-messaging-'));
    directories.push(dir);
    return dir;
}
function connector(sessionDir = path.join(fixture(), 'auth'), extra = {}) {
    const value = new WhatsAppConnector({ sessionDir, onMessage: async () => {}, ...extra });
    connectors.push(value);
    return value;
}
afterEach(() => {
    connectors.splice(0).forEach(value => value.dispose());
    directories.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }));
    vi.restoreAllMocks();
});

describe('native messaging contract', () => {
    it('constructs through the native addon without creating auth storage', async () => {
        const sessionDir = path.join(fixture(), 'auth');
        const value = connector(sessionDir);
        expect(value.provider).toBe('whatsapp');
        expect(value.getStatus()).toBe('disconnected');
        expect(value.isConnected()).toBe(false);
        expect(value.getLastError()).toBeNull();
        expect(value.getMirrorAccountKey()).toBeUndefined();
        expect(existsSync(sessionDir)).toBe(false);
        await expect(value.send('123@g.us', 'hello', { replyToId: 'previous' })).rejects.toMatchObject({ code: 'Disconnected', delivery: 'NotAttempted', retryable: false });
        await expect(value.listTargets()).rejects.toMatchObject({ code: 'Disconnected' });
        await expect(value.listGroups()).rejects.toMatchObject({ code: 'Disconnected', delivery: 'NotAttempted' });
        await expect(value.createGroup('CoC')).rejects.toMatchObject({ code: 'Disconnected', delivery: 'NotAttempted' });
        await expect(value.createGroup('  ')).rejects.toMatchObject({ code: 'Invalid', delivery: 'NotAttempted' });
        await value.stop();
        await value.stop();
    });
    it('rejects unsupported mentions and invalid media before dispatch', async () => {
        const value = connector();
        await expect(value.send('123@g.us', 'hello', { mentions: [{ id: '123', displayName: 'User' }] }))
            .rejects.toMatchObject({ code: 'Unsupported', delivery: 'NotAttempted' });
        await expect(value.sendMedia('123@g.us', { bytes: Buffer.from('not png'), filename: 'capture.png', mimeType: 'image/png' }))
            .rejects.toMatchObject({ code: 'Invalid', delivery: 'NotAttempted' });
        await expect(value.resolveTarget({ unexpected: 'shape' })).rejects.toMatchObject({ code: 'Invalid' });
    });
    it('reports safe storage failures without account or network work', async () => {
        const file = path.join(fixture(), 'file');
        writeFileSync(file, 'fixture');
        const value = connector(file);
        await expect(value.start()).rejects.toMatchObject({ code: 'Storage', delivery: 'NotAttempted' });
        expect(value.getStatus()).toBe('disconnected');
        expect(value.getLastError()).not.toContain(file);
        await value.stop();
    });
    it('cancels before startup and closes permanently on dispose', async () => {
        const sessionDir = path.join(fixture(), 'auth');
        const value = connector(sessionDir);
        const controller = new AbortController(); controller.abort();
        await expect(value.start({ signal: controller.signal })).rejects.toMatchObject({ code: 'Cancelled' });
        expect(existsSync(sessionDir)).toBe(false);
        value.dispose();
        expect(value.getStatus()).toBe('disconnected');
        await expect(value.start()).rejects.toMatchObject({ code: 'Closed' });
        await expect(value.send('123@g.us', 'hello')).rejects.toMatchObject({ code: 'Closed' });
    });
    it('cancels native requests, releases their ids, and disposes permanently', async () => {
        const file = path.join(fixture(), 'file'); writeFileSync(file, 'fixture');
        const native = new (loadNativeMessaging().NativeMessagingConnector)({ sessionDir: file }, async () => {});
        try {
            expect(native.getMirrorAccountKey()).toBeNull();
            const first = native.start(10);
            const failure = expect(first).rejects.toThrow();
            native.cancel(10);
            await failure;
            await expect(native.listTargets(10)).rejects.toThrow('[messaging]' + JSON.stringify({
                code: 'Disconnected', delivery: 'NotAttempted', retryable: false, retryAfterMs: null,
            }));
            await native.stop();
            expect(native.getMirrorAccountKey()).toBeNull();
            native.dispose();
            expect(native.getMirrorAccountKey()).toBeNull();
            expect(() => native.send(11, '123@g.us', 'hello')).toThrow('[messaging]' + JSON.stringify({
                code: 'Closed', delivery: 'NotAttempted', retryable: false, retryAfterMs: null,
            }));
        } finally { native.dispose(); }
    });
});

describe('messaging event and cancellation boundary', () => {
    function synthetic(extra = {}) {
        let callback!: (event: Bindings.NativeMessagingEvent) => Promise<void>;
        class Native {
            generation = 0;
            provider = 'whatsapp';
            constructor(_options: unknown, onEvent: typeof callback) { callback = onEvent; }
            start = vi.fn(async () => { this.generation++; });
            stop = vi.fn(async () => { this.generation++; });
            send = vi.fn(async () => 'sent');
            listTargets = vi.fn(async (): Promise<Bindings.MessagingTarget[]> => []);
            resolveTarget = vi.fn(async (_requestId: number, _specJson: string) => '123@g.us');
            sendMedia = vi.fn(async () => 'media');
            react = vi.fn(async () => {});
            getStatus = () => 'connected';
            isConnected = () => true;
            getLastError = () => null;
            getMirrorAccountKey = vi.fn((): string | null => 'account-a');
            cancel = vi.fn();
            dispose = vi.fn();
        }
        // Match native class prototypes while retaining per-instance spy methods.
        for (const method of ['start', 'stop', 'send', 'listTargets', 'resolveTarget', 'sendMedia', 'react', 'getStatus', 'isConnected', 'getLastError', 'getMirrorAccountKey', 'cancel', 'dispose']) {
            Object.defineProperty(Native.prototype, method, { value() {}, configurable: true, writable: true });
        }
        let instance!: Native;
        class Factory extends Native { constructor(...args: ConstructorParameters<typeof Native>) { super(...args); instance = this; } }
        vi.spyOn(loader, 'loadNativeAddon').mockReturnValue({ NativeMessagingConnector: Factory } as never);
        const onMessage = vi.fn(async (_message: unknown) => {});
        const value = connector('unused', { onMessage, ...extra });
        return { value, onMessage, native: instance, emit: (event: Partial<Bindings.NativeMessagingEvent>) => callback({ generation: instance.generation, kind: 'message', ...event } as Bindings.NativeMessagingEvent) };
    }
    it('preserves explicit group listing and creation APIs through the shared native contract', async () => {
        const { value, native } = synthetic();
        await value.start();
        native.listTargets.mockResolvedValue([
            { id: '123@g.us', name: 'CoC' }, { id: '456@g.us', name: 'Other repository' },
        ]);
        await expect(value.listGroups()).resolves.toEqual([
            { jid: '123@g.us', name: 'CoC' }, { jid: '456@g.us', name: 'Other repository' },
        ]);
        await expect(value.createGroup('New group')).resolves.toBe('123@g.us');
        expect(native.listTargets).toHaveBeenCalledOnce();
        expect(native.resolveTarget).toHaveBeenCalledExactlyOnceWith(expect.any(Number), JSON.stringify('New group'));
    });
    it('discards retry permission and never replays group creation with an unknown outcome', async () => {
        const { value, native } = synthetic();
        await value.start();
        native.resolveTarget.mockRejectedValue(new Error('[messaging]' + JSON.stringify({
            code: 'Send', delivery: 'Unknown', retryable: true, retryAfterMs: 1000,
        })));
        await expect(value.createGroup('CoC')).rejects.toMatchObject({
            code: 'Send', delivery: 'Unknown', retryable: false, retryAfterMs: undefined,
        });
        expect(native.resolveTarget).toHaveBeenCalledOnce();
    });
    it('cancels only the pending group creation and ignores its late result', async () => {
        const { value, native } = synthetic();
        await value.start();
        const controller = new AbortController();
        controller.abort();
        await expect(value.createGroup('Before dispatch', { signal: controller.signal })).rejects.toMatchObject({
            code: 'Cancelled', delivery: 'NotAttempted', retryable: false,
        });
        expect(native.resolveTarget).not.toHaveBeenCalled();
        let release!: (id: string) => void;
        native.resolveTarget.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        const pending = new AbortController();
        const creating = value.createGroup('CoC', { signal: pending.signal });
        const failure = expect(creating).rejects.toMatchObject({ code: 'Cancelled', delivery: 'Unknown', retryable: false });
        const requestId = native.resolveTarget.mock.calls[0][0];
        pending.abort();
        await failure;
        expect(native.cancel).toHaveBeenCalledExactlyOnceWith(requestId);
        release('late-group@g.us');
        await expect(value.listGroups()).resolves.toEqual([]);
        await expect(value.send('original@g.us', 'still connected')).resolves.toBe('sent');
        expect(native.resolveTarget).toHaveBeenCalledOnce();
    });
    it('times out group creation without retrying and suppresses late success', async () => {
        const { value, native } = synthetic();
        await value.start();
        vi.useFakeTimers();
        try {
            let release!: (id: string) => void;
            native.resolveTarget.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
            const creating = value.createGroup('CoC', { timeoutMs: 100 });
            const failure = expect(creating).rejects.toMatchObject({ code: 'Timeout', delivery: 'Unknown', retryable: false });
            await vi.advanceTimersByTimeAsync(100);
            await failure;
            release('late-group@g.us');
            await vi.runAllTimersAsync();
            expect(native.resolveTarget).toHaveBeenCalledOnce();
            expect(native.cancel).toHaveBeenCalledExactlyOnceWith(native.resolveTarget.mock.calls[0][0]);
        } finally { vi.useRealTimers(); }
    });
    it('exposes only the active paired account and revokes identity synchronously on stop and disposal', async () => {
        const { value, native } = synthetic();
        expect(value.getMirrorAccountKey()).toBeUndefined();
        await value.start();
        expect(value.getMirrorAccountKey()).toBe('account-a');
        native.getMirrorAccountKey.mockReturnValue(null);
        expect(value.getMirrorAccountKey()).toBeUndefined();
        native.getMirrorAccountKey.mockReturnValue('account-a');
        const stopping = value.stop();
        expect(value.getMirrorAccountKey()).toBeUndefined();
        await stopping;
        native.getMirrorAccountKey.mockReturnValue('account-b');
        await value.start();
        expect(value.getMirrorAccountKey()).toBe('account-b');
        value.dispose();
        expect(value.getMirrorAccountKey()).toBeUndefined();
    });
    it('hides account identity after failed startup', async () => {
        const { value, native } = synthetic();
        native.start.mockRejectedValue(new Error('[messaging:Storage:NotAttempted]'));
        await expect(value.start()).rejects.toMatchObject({ code: 'Storage' });
        expect(value.getMirrorAccountKey()).toBeUndefined();
    });
    it('rejects an addon missing paired-account identity support', () => {
        synthetic();
        const addon = loader.loadNativeAddon() as unknown as { NativeMessagingConnector: { prototype: object } };
        Reflect.deleteProperty(Object.getPrototypeOf(addon.NativeMessagingConnector.prototype), 'getMirrorAccountKey');
        expect(() => connector('unused')).toThrow(loader.NativeAddonLoadError);
    });
    it('projects structured observer failures and discards provider details', async () => {
        const onError = vi.fn(async (_error: MessagingError) => {});
        const { value, emit } = synthetic({ onError });
        await value.start();
        await emit({ kind: 'error', error: {
            code: 'RateLimited', delivery: 'Rejected', retryable: true, retryAfterMs: 1500,
            providerBody: 'private-token https://private.example/account',
        } } as unknown as Partial<Bindings.NativeMessagingEvent>);
        const error = onError.mock.calls[0][0];
        expect(error).toBeInstanceOf(MessagingError);
        expect(error).toMatchObject({ code: 'RateLimited', delivery: 'Rejected', retryable: true, retryAfterMs: 1500 });
        expect(String(error)).not.toContain('private');
        expect(error).not.toHaveProperty('providerBody');
    });
    it.each([
        { code: 'Timeout', delivery: 'Unknown', retryable: true, retryAfterMs: 1000 },
        { code: 'privateToken', delivery: 'Rejected', retryable: true },
        { code: 'Send', delivery: 'Rejected', retryable: true, retryAfterMs: -1 },
        'private-token https://private.example/account',
        null,
    ])('fails closed on unsafe observer evidence: %j', async evidence => {
        const onError = vi.fn(async (_error: MessagingError) => {});
        const { value, emit } = synthetic({ onError });
        await value.start();
        await emit({ kind: 'error', error: evidence } as unknown as Partial<Bindings.NativeMessagingEvent>);
        expect(onError.mock.calls[0][0]).toMatchObject({
            code: evidence && typeof evidence === 'object' && evidence.code === 'Timeout' ? 'Timeout' : 'Connection',
            delivery: 'Unknown', retryable: false, retryAfterMs: undefined,
        });
    });
    it.each(['throw', 'reject'])('contains error observer %s without recursion and keeps delivering', async mode => {
        const onError = vi.fn(() => {
            if (mode === 'throw') throw new Error('private callback failure');
            return Promise.reject(new Error('private callback failure'));
        });
        const { value, emit, onMessage } = synthetic({ onError });
        await value.start();
        await expect(emit({ kind: 'error', error: { code: 'Connection', delivery: 'NotAttempted', retryable: false } } as Partial<Bindings.NativeMessagingEvent>)).resolves.toBeUndefined();
        expect(onError).toHaveBeenCalledOnce();
        await emit({ message: { conversationId: 'chat', messageId: 'next', text: 'hello', images: [] } });
        expect(onMessage).toHaveBeenCalledOnce();
    });
    it.each(['status', 'pairing'])('contains rejected %s callbacks and reports safe evidence', async kind => {
        const failure = vi.fn(async () => { throw new Error('private callback failure'); });
        const onError = vi.fn(async (_error: MessagingError) => {});
        const { value, emit } = synthetic({
            onError, ...(kind === 'status' ? { onStatusChange: failure } : { onPairing: failure }),
        });
        await value.start();
        await emit({ kind, status: 'connected', pairing: { kind: 'qr', code: 'fixture' } } as Partial<Bindings.NativeMessagingEvent>);
        expect(onError.mock.calls[0][0]).toMatchObject({ code: 'Connection', delivery: 'Unknown', retryable: false });
        await expect(value.stop()).resolves.toBeUndefined();
        expect(onError).toHaveBeenCalledOnce();
    });
    it('reports a rejected message callback safely and suppresses stale error events', async () => {
        const onError = vi.fn(async (_error: MessagingError) => {});
        const { value, emit, native, onMessage } = synthetic({ onError });
        await value.start();
        onMessage.mockRejectedValueOnce(new Error('private callback failure'));
        await emit({ message: { conversationId: 'chat', messageId: 'one', text: 'hello', images: [] } });
        expect(onError.mock.calls[0][0]).toMatchObject({ code: 'Connection', delivery: 'Unknown', retryable: false });
        expect(String(onError.mock.calls[0][0])).not.toContain('private');
        const generation = native.generation;
        await value.stop();
        await value.start();
        await emit({ generation, kind: 'error', error: { code: 'Disconnected', delivery: 'NotAttempted', retryable: false } } as Partial<Bindings.NativeMessagingEvent>);
        expect(onError).toHaveBeenCalledOnce();
        value.dispose();
        await emit({ kind: 'error', error: { code: 'Disconnected', delivery: 'NotAttempted', retryable: false } } as Partial<Bindings.NativeMessagingEvent>);
        expect(onError).toHaveBeenCalledOnce();
    });
    it('does not publish callback failures after stop while a callback is pending', async () => {
        const onError = vi.fn();
        const { value, emit, onMessage } = synthetic({ onError });
        let reject!: (error: Error) => void;
        onMessage.mockImplementationOnce(() => new Promise<void>((_, failure) => { reject = failure; }));
        await value.start();
        const delivery = emit({ message: { conversationId: 'chat', messageId: 'one', text: 'hello', images: [] } });
        await value.stop();
        reject(new Error('late callback failure'));
        await delivery;
        expect(onError).not.toHaveBeenCalled();
    });
    it('preserves definite rejection and retry evidence without exposing provider details', async () => {
        const { value, native } = synthetic();
        native.send.mockRejectedValue(new Error('[messaging]' + JSON.stringify({
            code: 'RateLimited', delivery: 'Rejected', retryable: true, retryAfterMs: 1500,
            providerBody: 'private-token https://private.example/account',
        })));
        const error = await value.send('target', 'hello').catch(error => error as MessagingError);
        expect(error).toBeInstanceOf(MessagingError);
        expect(error).toMatchObject({ code: 'RateLimited', delivery: 'Rejected', retryable: true, retryAfterMs: 1500 });
        expect(String(error)).not.toContain('private');
        expect(error).not.toHaveProperty('providerBody');
        expect(native.send).toHaveBeenCalledOnce();
    });
    it('discards retry evidence for unknown delivery and never replays the write', async () => {
        const { value, native } = synthetic();
        native.send.mockRejectedValue(new Error('[messaging]' + JSON.stringify({
            code: 'Timeout', delivery: 'Unknown', retryable: true, retryAfterMs: 1000,
        })));
        await expect(value.send('target', 'hello')).rejects.toMatchObject({
            code: 'Timeout', delivery: 'Unknown', retryable: false, retryAfterMs: undefined,
        });
        expect(native.send).toHaveBeenCalledOnce();
    });
    it.each([
        'provider secret https://private.example/account',
        '[messaging]{bad-json',
        '[messaging]{"code":"privateToken","delivery":"Rejected","retryable":true}',
        '[messaging]{"code":"Send","delivery":"Rejected","retryable":"true"}',
        '[messaging]{"code":"Send","delivery":"Rejected","retryable":true,"retryAfterMs":-1}',
        '[messaging]{"code":"Send","delivery":"Rejected","retryable":true,"retryAfterMs":4294967296}',
        '[messaging:privateToken:Unknown]',
    ])('fails closed on malformed error evidence: %s', async message => {
        const { value, native } = synthetic();
        native.send.mockRejectedValue(new Error(message));
        const error = await value.send('target', 'hello').catch(error => error as MessagingError);
        expect(error).toMatchObject({ code: 'Connection', delivery: 'Unknown', retryable: false, retryAfterMs: undefined });
        expect(String(error)).toBe('MessagingError: Messaging operation failed: Connection (Unknown).');
    });
    it('decodes the original safe native envelope while rebuilding local addons', async () => {
        const { value, native } = synthetic();
        native.send.mockRejectedValue(new Error('[messaging:Unsupported:NotAttempted] safe failure'));
        await expect(value.send('target', 'hello')).rejects.toMatchObject({
            code: 'Unsupported', delivery: 'NotAttempted', retryable: false,
        });
    });
    it('keeps image acquisition lazy and rejects stale queued messages', async () => {
        const { value, onMessage, native, emit } = synthetic();
        const download = vi.fn(async () => Buffer.from('image'));
        await value.start();
        const event = { message: { conversationId: '123@g.us', messageId: 'one', text: 'hello', images: [{ mimeType: 'image/png', download, cancel: vi.fn() }], rawJson: '{"fromMe":true}' } } as Partial<Bindings.NativeMessagingEvent>;
        await emit(event);
        expect(download).not.toHaveBeenCalled();
        const received = onMessage.mock.calls[0][0] as { raw: unknown; images: Array<{ download(options: { maxBytes: number }): Promise<Buffer> }> };
        expect(received.raw).toEqual({ fromMe: true });
        await expect(received.images[0].download({ maxBytes: 100 })).resolves.toEqual(Buffer.from('image'));
        const oldGeneration = native.generation;
        await value.stop();
        await value.start();
        await emit({ ...event, generation: oldGeneration });
        expect(onMessage).toHaveBeenCalledOnce();
        await expect(received.images[0].download({ maxBytes: 100 })).rejects.toMatchObject({ code: 'Cancelled' });
    });
    it('cancels one write without replaying it or accepting its late result', async () => {
        const { value, native } = synthetic();
        await value.start();
        let release!: (id: string) => void;
        native.send.mockImplementation(() => new Promise(resolve => { release = resolve; }));
        const controller = new AbortController();
        const sending = value.send('123@g.us', 'hello', undefined, { signal: controller.signal });
        const failure = expect(sending).rejects.toMatchObject({ code: 'Cancelled', delivery: 'Unknown' });
        controller.abort();
        await failure;
        expect(native.cancel).toHaveBeenCalledOnce();
        expect(native.send).toHaveBeenCalledOnce();
        release('late');
        native.send.mockResolvedValue('next');
        await expect(value.send('123@g.us', 'next')).resolves.toBe('next');
    });
    it('rejects an older addon that lacks the messaging capability', () => {
        vi.spyOn(loader, 'loadNativeAddon').mockReturnValue({} as never);
        expect(() => connector('unused')).toThrow(loader.NativeAddonLoadError);
    });
});
