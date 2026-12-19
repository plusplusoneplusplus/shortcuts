/**
 * The WhatsApp bot. Its lifecycle, status mapping and inbound filtering live in
 * Rust (`sdks/connector`, `NativeWhatsAppBot`); this module turns
 * `AbortSignal`s and deadlines into request ids, projects native errors, and
 * contains the host's callbacks so one failing observer cannot break the bot.
 */

import { decodeMessagingError, MessagingError } from '../sdks/messaging-sdk/node/src/messaging';
import type {
    ConnectorStatus, ImageDownloadOptions, MessagingInboundImage, MessagingRequestOptions, MessagingSendOptions,
    MessagingTarget,
} from '../sdks/messaging-sdk/node/src/messaging';
import { loadNativeSdksAddon, NativeAddonLoadError } from './loader';
import {
    imageDownloadErrorMessage, isRasterImageMimeType, validateWhatsAppMedia, whatsAppMediaErrorMessage,
} from './connector';

export interface InboundImage extends MessagingInboundImage {}

export interface InboundWAMessage {
    /** Chat or group that contains the message. */
    chatJid: string;
    /** Author within a group, when supplied by WhatsApp. */
    participantJid?: string;
    /** Whether the paired account sent the message. */
    fromMe: boolean;
    /** Kept for existing consumers; identical to chatJid. */
    senderJid: string;
    messageId: string;
    quotedMessageId?: string;
    text: string;
    senderName?: string;
    images?: InboundImage[];
}

export type BotStatus = 'disconnected' | 'connecting' | 'qr-pending' | 'connected' | 'creating-group';

export interface BotOptions {
    /** Directory for native SQLite authentication; pair afresh, never use Baileys credentials. */
    sessionDir: string;
    /** Device name shown in WhatsApp's "Linked Devices" (default: "CoC"). */
    deviceName?: string;
    /** Called when an inbound message arrives. Images require receiveImages. */
    onMessage: (msg: InboundWAMessage) => Promise<void>;
    /** Opt into images and their captions; default false for existing consumers. */
    receiveImages?: boolean;
    /** If true, print QR to terminal (default: true). */
    printQR?: boolean;
    /** Called when a new QR code is available for pairing. */
    onQR?: (qr: string) => void;
    /** Called when connection state changes. */
    onStatusChange?: (status: BotStatus) => void;
}

/** Decoded attachment bytes; raster images send natively, other MIME types as documents. */
export interface WhatsAppOutboundMedia {
    bytes: Buffer;
    filename: string;
    mimeType: string;
    caption?: string;
}

export type WhatsAppMediaErrorCode = 'invalid' | 'size-limit' | 'disconnected' | 'timeout' | 'send';

/** Safe errors without provider details, filenames or paths; uncertain sends must not be replayed. */
export class WhatsAppMediaError extends Error {
    readonly outcome: 'not-attempted' | 'unknown';

    constructor(readonly code: WhatsAppMediaErrorCode) {
        super(whatsAppMediaErrorMessage(code));
        this.name = 'WhatsAppMediaError';
        this.outcome = code === 'timeout' || code === 'send' ? 'unknown' : 'not-attempted';
    }
}

export type ImageDownloadErrorCode = 'unsupported' | 'size-limit' | 'timeout' | 'cancelled' | 'download' | 'access-denied';

/** Safe to show to users: never includes provider bodies, URLs or credentials. */
export class ImageDownloadError extends Error {
    constructor(readonly code: ImageDownloadErrorCode) {
        super(imageDownloadErrorMessage(code));
        this.name = 'ImageDownloadError';
    }
}

interface NativeBotEvent {
    generation: number;
    kind: 'status' | 'qr' | 'message';
    status?: BotStatus | null;
    qr?: string | null;
    message?: {
        chatJid: string; participantJid?: string | null; fromMe: boolean; senderJid: string; messageId: string;
        quotedMessageId?: string | null; text: string; senderName?: string | null;
        images: NativeBotImage[];
    } | null;
}
interface NativeBotImage {
    readonly mimeType: string;
    download(requestId: number, maxBytes: number, timeoutMs?: number): Promise<Buffer>;
    cancel(requestId: number): void;
}
interface NativeWhatsAppBot {
    readonly generation: number;
    getNativeStatus(): BotStatus;
    getStatus(): ConnectorStatus;
    isConnected(): boolean;
    getLastQr(): string | null;
    getLastError(): string | null;
    getMirrorAccountKey(): string | null;
    start(requestId: number): Promise<void>;
    stop(): Promise<void>;
    send(requestId: number, jid: string, text: string, options?: MessagingSendOptions): Promise<string>;
    sendMedia(requestId: number, jid: string, media: WhatsAppOutboundMedia, options?: MessagingSendOptions): Promise<string>;
    react(requestId: number, jid: string, messageId: string, emoji: string): Promise<void>;
    listGroups(requestId: number): Promise<Array<{ jid: string; name: string }>>;
    listTargets(requestId: number): Promise<MessagingTarget[]>;
    createGroup(requestId: number, name: string): Promise<string>;
    cancel(requestId: number): void;
    dispose(): void;
}
type NativeWhatsAppBotConstructor = new (
    options: { sessionDir: string; deviceName?: string; receiveImages?: boolean; printQr?: boolean },
    callback: (event: NativeBotEvent) => Promise<void>,
) => NativeWhatsAppBot;

function loadNativeWhatsAppBot(): NativeWhatsAppBotConstructor {
    const addon = loadNativeSdksAddon() as { NativeWhatsAppBot?: NativeWhatsAppBotConstructor };
    if (typeof addon.NativeWhatsAppBot !== 'function') {
        throw new NativeAddonLoadError(
            '@plusplusoneplusplus/coc-native: the SDK addon does not export the WhatsApp bot.\n' +
                'The binary predates it — rebuild it with `npm run build:native:sdks -w packages/coc-native`.',
        );
    }
    return addon.NativeWhatsAppBot;
}

const IMAGE_CODES: Record<string, ImageDownloadErrorCode> = {
    SizeLimit: 'size-limit', Unsupported: 'unsupported', Timeout: 'timeout', Cancelled: 'cancelled',
    Permission: 'access-denied',
};

/** Fire a host callback without letting it throw or reject into the bot. */
function contained(call: () => unknown): void {
    try { void Promise.resolve(call()).catch(() => {}); } catch { /* Contain observers. */ }
}

export class WhatsAppBot {
    readonly provider = 'whatsapp';
    private native: NativeWhatsAppBot | null = null;
    private lifetime = new AbortController();
    private nextId = 0;

    constructor(private readonly opts: BotOptions) {}

    /** Revoke callbacks immediately; Rust serializes cleanup before it opens the same auth store. */
    start(request?: MessagingRequestOptions): Promise<void> {
        this.lifetime.abort();
        this.lifetime = new AbortController();
        const native = this.ensureNative();
        return this.request(native, id => native.start(id), request);
    }

    stop(): Promise<void> {
        this.lifetime.abort();
        const native = this.native;
        if (!native) {
            contained(() => this.opts.onStatusChange?.('disconnected'));
            return Promise.resolve();
        }
        return native.stop().catch(error => decodeMessagingError(error));
    }

    send(jid: string, text: string, options?: MessagingSendOptions, request?: MessagingRequestOptions): Promise<string> {
        const native = this.requireNative();
        return this.request(native, id => native.send(id, jid, text, options), request, true);
    }
    async sendMedia(jid: string, media: WhatsAppOutboundMedia, options?: MessagingSendOptions, request?: MessagingRequestOptions): Promise<string> {
        const native = this.native;
        if (!media || !Buffer.isBuffer(media.bytes) || typeof media.filename !== 'string'
            || typeof media.mimeType !== 'string' || (media.caption !== undefined && typeof media.caption !== 'string')) {
            throw new WhatsAppMediaError('invalid');
        }
        if (!native) throw new WhatsAppMediaError(validateWhatsAppMedia(media.bytes, media.filename, media.mimeType) ?? 'disconnected');
        return this.request(native, id => native.sendMedia(id, jid, media, options), request, true);
    }
    react(jid: string, messageId: string, emoji: string, request?: MessagingRequestOptions): Promise<void> {
        const native = this.requireNative();
        return this.request(native, id => native.react(id, jid, messageId, emoji), { timeoutMs: 5_000, ...request }, true);
    }
    listGroups(request?: MessagingRequestOptions): Promise<Array<{ jid: string; name: string }>> {
        const native = this.requireNative();
        return this.request(native, id => native.listGroups(id), request);
    }
    listTargets(request?: MessagingRequestOptions): Promise<MessagingTarget[]> {
        const native = this.requireNative();
        return this.request(native, id => native.listTargets(id), request);
    }
    async resolveTarget(spec: unknown, request?: MessagingRequestOptions): Promise<string> {
        return this.createGroup(String(spec), request);
    }
    createGroup(name: string, request?: MessagingRequestOptions): Promise<string> {
        const native = this.requireNative();
        return this.request(native, id => native.createGroup(id, name), request, true);
    }
    isConnected(): boolean { return this.native?.isConnected() ?? false; }
    getStatus(): ConnectorStatus { return this.native?.getStatus() ?? 'disconnected'; }
    getNativeStatus(): BotStatus { return this.native?.getNativeStatus() ?? 'disconnected'; }
    getLastQR(): string | null { return this.native?.getLastQr() ?? null; }
    getLastError(): string | null { return this.native?.getLastError() ?? null; }
    getMirrorAccountKey(): string | undefined { return this.native?.getMirrorAccountKey() ?? undefined; }

    private ensureNative(): NativeWhatsAppBot {
        if (this.native) return this.native;
        const Native = loadNativeWhatsAppBot();
        const native: NativeWhatsAppBot = new Native({
            sessionDir: this.opts.sessionDir, deviceName: this.opts.deviceName,
            receiveImages: this.opts.receiveImages, printQr: this.opts.printQR ?? true,
        }, event => this.deliver(native, event));
        this.native = native;
        return native;
    }

    private requireNative(): NativeWhatsAppBot {
        if (!this.native) throw new MessagingError('Disconnected');
        return this.native;
    }

    private async deliver(native: NativeWhatsAppBot, event: NativeBotEvent): Promise<void> {
        if (event.generation !== native.generation) return;
        if (event.kind === 'status' && event.status) {
            const status = event.status;
            contained(() => this.opts.onStatusChange?.(status));
        } else if (event.kind === 'qr' && event.qr) {
            const qr = event.qr;
            contained(() => this.opts.onQR?.(qr));
        } else if (event.kind === 'message' && event.message) {
            const m = event.message;
            const inbound: InboundWAMessage = {
                chatJid: m.chatJid, ...(m.participantJid ? { participantJid: m.participantJid } : {}), fromMe: m.fromMe,
                senderJid: m.senderJid, messageId: m.messageId, text: m.text,
                quotedMessageId: m.quotedMessageId ?? undefined, senderName: m.senderName ?? undefined,
                ...(m.images.length ? { images: m.images.map(image => this.wrapImage(image)) } : {}),
            };
            try { await this.opts.onMessage(inbound); }
            catch { /* Contain observers without logging messages or provider details. */ }
        }
    }

    private wrapImage(image: NativeBotImage): InboundImage {
        const mimeType = image.mimeType.split(';')[0].trim().toLowerCase();
        const lifetime = this.lifetime;
        return {
            mimeType,
            download: async (options: ImageDownloadOptions) => {
                const timeoutMs = Math.min(options.timeoutMs ?? 30_000, 30_000);
                if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0 || options.maxBytes > 0xffff_ffff
                    || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
                    throw new RangeError('Invalid image download limits');
                }
                if (!isRasterImageMimeType(mimeType)) throw new ImageDownloadError('unsupported');
                const signal = options.signal ? AbortSignal.any([lifetime.signal, options.signal]) : lifetime.signal;
                try {
                    return await this.request(image, id => image.download(id, options.maxBytes, timeoutMs), { timeoutMs, signal });
                } catch (error) {
                    if (error instanceof MessagingError && IMAGE_CODES[error.code]) throw new ImageDownloadError(IMAGE_CODES[error.code]);
                    throw new ImageDownloadError('download');
                }
            },
        };
    }

    private async request<T>(
        native: { cancel(id: number): void }, dispatch: (id: number) => Promise<T>,
        options: MessagingRequestOptions = {}, write = false,
    ): Promise<T> {
        const timeout = options.timeoutMs ?? 30_000;
        if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 300_000) throw new MessagingError('Configuration');
        if (this.nextId >= 0xffff_ffff) throw new MessagingError('Invalid');
        const id = ++this.nextId;
        const deadline = new AbortController();
        const signal = AbortSignal.any([this.lifetime.signal, deadline.signal, ...(options.signal ? [options.signal] : [])]);
        let dispatched = false;
        const failure = () => new MessagingError(deadline.signal.aborted ? 'Timeout' : 'Cancelled', write && dispatched ? 'Unknown' : 'NotAttempted');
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
        } catch (error) {
            const message = error instanceof Error ? error.message : '';
            if (message.startsWith('[whatsapp-media]')) {
                const code = message.slice('[whatsapp-media]'.length) as WhatsAppMediaErrorCode;
                throw new WhatsAppMediaError(code);
            }
            return decodeMessagingError(error);
        } finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
    }
}
