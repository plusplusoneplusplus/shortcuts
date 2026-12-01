import { loadNativeAddon, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type ConnectorStatus = `${Bindings.MessagingConnectorStatus}`;
export type MessagingSendOptions = Bindings.MessagingSendOptions;
export type MessagingTarget = Bindings.MessagingTarget;
export type MessagingMention = Bindings.MessagingMention;
export type MessagingOutboundMedia = Bindings.MessagingOutboundMedia;
export type MessagingPairingChallenge = Bindings.MessagingPairingChallenge;
export type MessagingWhatsAppMetadata = Bindings.MessagingWhatsAppMetadata;
export type MessagingErrorCode = `${Bindings.MessagingErrorCode}`;
export type MessagingDelivery = `${Bindings.MessagingDelivery}`;

export interface ImageDownloadOptions {
    maxBytes: number;
    timeoutMs?: number;
    signal?: AbortSignal;
}
export interface MessagingInboundImage {
    mimeType: string;
    download(options: ImageDownloadOptions): Promise<Buffer>;
}
/** Rust owns the wire fields; the host wraps lazy images and decodes metadata. */
export type MessagingInboundMessage = Omit<Bindings.NativeMessagingMessage, 'images' | 'rawJson'> & {
    images?: MessagingInboundImage[];
    raw?: unknown;
};
export interface MessagingConnectorOptions {
    onMessage(message: MessagingInboundMessage): Promise<void>;
    onStatusChange?(status: ConnectorStatus): void;
    onPairing?(challenge: MessagingPairingChallenge): void;
    onError?(error: MessagingError): void | Promise<void>;
}
export interface MessagingRequestOptions { signal?: AbortSignal; timeoutMs?: number }

/** All providers share the Rust MessagingConnector contract. */
export interface MessagingConnector {
    readonly provider: string;
    start(options?: MessagingRequestOptions): Promise<void>;
    stop(): Promise<void>;
    send(target: string, text: string, options?: MessagingSendOptions, request?: MessagingRequestOptions): Promise<string>;
    listTargets(options?: MessagingRequestOptions): Promise<MessagingTarget[]>;
    resolveTarget(spec: unknown, options?: MessagingRequestOptions): Promise<string>;
    sendMedia(target: string, media: MessagingOutboundMedia, options?: MessagingSendOptions, request?: MessagingRequestOptions): Promise<string>;
    react(target: string, messageId: string, reaction: string, options?: MessagingRequestOptions): Promise<void>;
    getStatus(): ConnectorStatus;
    isConnected(): boolean;
    getLastError(): string | null;
    /** Opaque paired-account identity; unavailable outside the active lifetime. */
    getMirrorAccountKey(): string | undefined;
    dispose(): void;
}

export class MessagingError extends Error {
    override readonly name = 'MessagingError';
    readonly retryable: Bindings.MessagingFailure['retryable'];
    readonly retryAfterMs: Bindings.MessagingFailure['retryAfterMs'];
    constructor(
        readonly code: MessagingErrorCode,
        readonly delivery: MessagingDelivery = 'NotAttempted',
        retryable = false,
        retryAfterMs?: number,
    ) {
        super(`Messaging operation failed: ${code} (${delivery}).`);
        this.retryable = delivery !== 'Unknown' && retryable;
        this.retryAfterMs = delivery === 'Unknown' ? undefined : retryAfterMs;
    }
}

// Exhaustive against the generated enum so new Rust codes cannot be silently lost.
const errorCodes = {
    Disconnected: true, Configuration: true, Authentication: true, Permission: true,
    NotFound: true, RateLimited: true, Rejected: true, Protocol: true, Network: true,
    Invalid: true, SizeLimit: true, Unsupported: true, Storage: true, Connection: true,
    Timeout: true, Cancelled: true, Closed: true, Send: true, Read: true, Download: true,
} satisfies Record<MessagingErrorCode, true>;
function isErrorCode(value: unknown): value is MessagingErrorCode {
    return typeof value === 'string' && Object.hasOwn(errorCodes, value);
}
function isDelivery(value: unknown): value is MessagingDelivery {
    return value === 'NotAttempted' || value === 'Rejected' || value === 'Unknown';
}
/** Project only generated failure evidence, shared by requests and observers. */
function projectFailure(value: unknown): MessagingError {
    if (value && typeof value === 'object') {
        const data = value as Record<string, unknown>;
        if (isErrorCode(data.code) && isDelivery(data.delivery) && typeof data.retryable === 'boolean'
            && (data.retryAfterMs == null || (typeof data.retryAfterMs === 'number'
                && Number.isInteger(data.retryAfterMs) && data.retryAfterMs >= 0 && data.retryAfterMs <= 0xffff_ffff))) {
            return new MessagingError(data.code, data.delivery, data.retryable, (data.retryAfterMs ?? undefined) as number | undefined);
        }
    }
    return new MessagingError('Connection', 'Unknown');
}
function decode(error: unknown): never {
    if (error instanceof NativeAddonLoadError || error instanceof MessagingError) throw error;
    const message = error instanceof Error ? error.message : '';
    if (message.startsWith('[messaging]')) {
        let value: unknown;
        try { value = JSON.parse(message.slice('[messaging]'.length)); } catch { /* Fail closed below. */ }
        throw projectFailure(value);
    }
    // Accept the original safe envelope while older local binaries are rebuilt.
    const match = /^\[messaging:([A-Za-z]+):(NotAttempted|Unknown)\]/.exec(message);
    if (match && isErrorCode(match[1]) && isDelivery(match[2])) throw new MessagingError(match[1], match[2]);
    throw new MessagingError('Connection', 'Unknown');
}

type MessagingAddon = Pick<typeof Bindings, 'NativeMessagingConnector'>;
export function loadNativeMessaging(): MessagingAddon {
    const addon = loadNativeAddon() as Partial<MessagingAddon>;
    const connector = addon.NativeMessagingConnector;
    if (typeof connector !== 'function' || ![
        'start', 'stop', 'send', 'sendMedia', 'react', 'listTargets', 'resolveTarget',
        'getStatus', 'isConnected', 'getLastError', 'getMirrorAccountKey', 'cancel', 'dispose',
    ].every(method => typeof Reflect.get(connector.prototype, method) === 'function')) {
        throw new NativeAddonLoadError('@plusplusoneplusplus/coc-native: missing messaging connector capability. Rebuild with `npm run build:native -w packages/coc-native`.');
    }
    return { NativeMessagingConnector: connector };
}

export type WhatsAppConnectorOptions = Bindings.NativeWhatsAppConnectorOptions & MessagingConnectorOptions;

/** Native WhatsApp implementation; stores auth separately from Baileys JSON. */
export class WhatsAppConnector implements MessagingConnector {
    readonly provider = 'whatsapp';
    private readonly native: Bindings.NativeMessagingConnector;
    private lifetime = new AbortController();
    private nextId = 0;
    private active = false;
    private closed = false;
    private epoch = 0;

    constructor(private readonly options: WhatsAppConnectorOptions) {
        if (typeof options.onMessage !== 'function') throw new MessagingError('Configuration');
        const owner = new WeakRef(this);
        this.native = new (loadNativeMessaging().NativeMessagingConnector)(options, async event => {
            const connector = owner.deref();
            if (!connector || !connector.active || event.generation !== connector.native.generation) return;
            try { await connector.deliver(event); }
            catch {
                // A failing error observer must not be called recursively.
                if (event.kind !== 'error' && connector.active && event.generation === connector.native.generation) {
                    try { await connector.options.onError?.(new MessagingError('Connection', 'Unknown')); } catch {}
                }
            }
        });
    }

    async start(options: MessagingRequestOptions = {}): Promise<void> {
        if (this.closed) throw new MessagingError('Closed');
        this.lifetime.abort();
        this.lifetime = new AbortController();
        this.active = true;
        const epoch = ++this.epoch;
        try { await this.request(this.native, id => this.native.start(id), options); }
        catch (error) { if (epoch === this.epoch) this.active = false; throw error; }
    }
    async stop(): Promise<void> {
        this.active = false;
        this.lifetime.abort();
        const epoch = ++this.epoch;
        try { await this.native.stop(); }
        catch (error) { decode(error); }
        if (epoch === this.epoch) {
            try { await this.options.onStatusChange?.('disconnected'); } catch {}
        }
    }
    send(target: string, text: string, options?: MessagingSendOptions, request?: MessagingRequestOptions): Promise<string> {
        return this.request(this.native, id => this.native.send(id, target, text, options), request, true);
    }
    listTargets(options?: MessagingRequestOptions): Promise<MessagingTarget[]> {
        return this.request(this.native, id => this.native.listTargets(id), options);
    }
    /** Participating WhatsApp groups, using the existing bot's public shape. */
    async listGroups(options?: MessagingRequestOptions): Promise<Array<{ jid: string; name: string }>> {
        return (await this.listTargets(options)).map(({ id, name }) => ({ jid: id, name }));
    }
    /** Creates a group once. An unknown outcome must never be automatically retried. */
    createGroup(name: string, options?: MessagingRequestOptions): Promise<string> {
        return this.resolveTarget(name, options);
    }
    resolveTarget(spec: unknown, options?: MessagingRequestOptions): Promise<string> {
        const json = JSON.stringify(spec);
        if (json === undefined) return Promise.reject(new MessagingError('Invalid'));
        return this.request(this.native, id => this.native.resolveTarget(id, json), options, true);
    }
    sendMedia(target: string, media: MessagingOutboundMedia, options?: MessagingSendOptions, request?: MessagingRequestOptions): Promise<string> {
        return this.request(this.native, id => this.native.sendMedia(id, target, media, options), request, true);
    }
    react(target: string, messageId: string, reaction: string, options?: MessagingRequestOptions): Promise<void> {
        return this.request(this.native, id => this.native.react(id, target, messageId, reaction), options, true);
    }
    getStatus(): ConnectorStatus { return this.closed ? 'disconnected' : this.native.getStatus(); }
    isConnected(): boolean { return this.getStatus() === 'connected'; }
    getLastError(): string | null { return this.native.getLastError() ?? null; }
    getMirrorAccountKey(): string | undefined {
        return this.active && !this.closed ? this.native.getMirrorAccountKey() ?? undefined : undefined;
    }
    dispose(): void {
        if (this.closed) return;
        this.closed = true;
        this.active = false;
        this.epoch++;
        this.lifetime.abort();
        this.native.dispose();
    }

    private async deliver(event: Bindings.NativeMessagingEvent): Promise<void> {
        if (event.kind === 'status' && event.status) await this.options.onStatusChange?.(event.status);
        if (event.kind === 'pairing' && event.pairing) await this.options.onPairing?.(event.pairing);
        if (event.kind === 'error') await this.options.onError?.(projectFailure(event.error));
        const value = event.message;
        if (event.kind !== 'message' || !value) return;
        const lifetime = this.lifetime.signal;
        const images = value.images.map(image => ({
            mimeType: image.mimeType,
            download: (options: ImageDownloadOptions) => {
                if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0 || options.maxBytes > 0xffff_ffff) {
                    return Promise.reject(new MessagingError('Invalid'));
                }
                const signal = options.signal ? AbortSignal.any([lifetime, options.signal]) : lifetime;
                return this.request(image, id => image.download(id, options.maxBytes, options.timeoutMs), { ...options, signal });
            },
        }));
        await this.options.onMessage({
            conversationId: value.conversationId, messageId: value.messageId, text: value.text,
            replyToId: value.replyToId ?? undefined, senderName: value.senderName ?? undefined,
            senderId: value.senderId ?? undefined, ...(images.length ? { images } : {}),
            ...(value.rawJson ? { raw: JSON.parse(value.rawJson) } : {}),
        });
    }

    private async request<T>(native: { cancel(id: number): void }, dispatch: (id: number) => Promise<T>, options: MessagingRequestOptions = {}, write = false): Promise<T> {
        if (this.closed) throw new MessagingError('Closed');
        const timeout = options.timeoutMs ?? 30_000;
        if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 300_000) throw new MessagingError('Configuration');
        if (this.nextId >= 0xffff_ffff) throw new MessagingError('Invalid');
        const id = ++this.nextId;
        const deadline = new AbortController();
        const signal = AbortSignal.any([this.lifetime.signal, deadline.signal, ...(options.signal ? [options.signal] : [])]);
        let dispatched = false;
        const failure = () => new MessagingError(this.closed ? 'Closed' : deadline.signal.aborted ? 'Timeout' : 'Cancelled', write && dispatched ? 'Unknown' : 'NotAttempted');
        let abort = () => {};
        const cancelled = new Promise<never>((_, reject) => {
            abort = () => { native.cancel(id); reject(failure()); };
            signal.addEventListener('abort', abort, { once: true });
        });
        const timer = setTimeout(() => deadline.abort(), timeout).unref();
        try {
            if (signal.aborted) throw failure();
            const promise = dispatch(id);
            dispatched = true;
            const value = await Promise.race([promise, cancelled]);
            if (signal.aborted) throw failure();
            return value;
        } catch (error) { return decode(error); }
        finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
    }
}
