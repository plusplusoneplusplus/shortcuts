/**
 * The WhatsApp connection when `coc-server` owns it
 * (`COC_STORE_OWNER_WHATSAPP=server`): the linked device, its settings and its
 * sign-in are there (`rust/server/src/whatsapp_connection` in coc-native), and
 * {@link WhatsAppMessagingManager} is never made. This process keeps the
 * newest state it was told, runs the commands and answers on the messages that
 * `coc-server` passes on, and asks it to send.
 */
import {
    ImageDownloadError, internalChannel, isRasterImageMimeType, MessagingError,
    type ImageDownloadErrorCode, type ImageDownloadOptions, type InboundImage, type InboundWAMessage, type InternalChannelClient,
} from '@plusplusoneplusplus/coc-native';
import type { FrontRegistration } from '../front-events';
import {
    readWhatsAppConfig, WhatsAppNotConnectedError,
    type WhatsAppConnection, type WhatsAppMessagingConfig, type WhatsAppMessagingStatus,
} from './whatsapp-messaging-manager';

/** Longer than `coc-server` takes to end one connection and make the next. */
const CALL_TIMEOUT_MS = 120_000;
const MAX_IMAGE_WAIT_MS = 30_000;

/** `coc-server`'s state; `resets` and `connects` count what happened, so nothing is missed between two of them. */
interface FrontState extends WhatsAppMessagingStatus {
    revision: number;
    resets: number;
    connects: number;
    accountKey: string | null;
}

type Failure =
    | { kind: 'not-connected' }
    | { kind: 'messaging'; code: MessagingError['code']; delivery: MessagingError['delivery'] }
    | { kind: 'message'; message: string };

type FrontMessage = Omit<InboundWAMessage, 'images'> & { resets: number; images: { id: string; mimeType: string }[] };

export class FrontWhatsApp implements WhatsAppConnection {
    private readonly channel: Pick<InternalChannelClient, 'call'>;
    private readonly configured: Promise<unknown>;
    private state: FrontState;
    /** Ends with the next reset. */
    private lifetime = new AbortController();
    private disposed = false;
    private messageHandler: Parameters<WhatsAppConnection['setMessageHandler']>[0] | null = null;
    private connectedHandler: (() => Promise<void> | void) | null = null;
    private resetHandler: (() => void) | null = null;
    private disposeHandler: (() => void) | null = null;

    /** Throws for settings that can't be read, as Node's own connection does. */
    constructor(dataDir: string, options: { channel?: Pick<InternalChannelClient, 'call'> } = {}) {
        this.channel = options.channel ?? internalChannel();
        this.state = {
            ...readWhatsAppConfig(dataDir), status: 'disconnected', error: null, qr: null,
            revision: 0, resets: 0, connects: 0, accountKey: null,
        };
        this.configured = this.run('configure', { dataDir });
        // Every call reports it.
        this.configured.catch(() => undefined);
    }

    getStatus(): WhatsAppMessagingStatus {
        const { enabled, deviceName, groupJid, groupName, status, error, qr } = this.state;
        return { enabled, deviceName, groupJid, groupName, status, error, qr };
    }

    getMirrorAccountKey(): string | undefined { return this.state.accountKey ?? undefined; }

    setMessageHandler(handler: (message: InboundWAMessage, signal?: AbortSignal) => Promise<void>): void { this.messageHandler = handler; }
    setConnectedHandler(handler: () => Promise<void> | void): void { this.connectedHandler = handler; }
    setConnectionResetHandler(handler: () => void): void { this.resetHandler = handler; }
    setDisposeHandler(handler: () => void): void { this.disposeHandler = handler; }

    updateConfig(config: Partial<WhatsAppMessagingConfig>): Promise<void> { return this.call('update', { config }); }
    connect(repair = false): Promise<void> { return this.call('connect', { repair }); }
    disconnect(): Promise<void> { return this.call('disconnect'); }
    disconnectForShutdown(): Promise<void> { return this.disconnect(); }
    send(text: string, quotedId?: string): Promise<string> { return this.call('send', { text, replyTo: quotedId }); }
    react(messageId: string): Promise<void> { return this.call('react', { messageId }); }
    listGroups(): Promise<Array<{ jid: string; name: string }>> { return this.call('groups'); }
    createGroup(name: string): Promise<{ jid: string; name: string }> { return this.call('create-group', { name }); }

    dispose(): void {
        this.disposed = true;
        this.reset();
        this.disposeHandler?.();
        this.disposeHandler = null;
        this.messageHandler = null;
    }

    /** The state after a change, from `coc-server`. */
    changed(state: FrontState): void {
        if (this.disposed || state.revision <= this.state.revision) {return;}
        const { resets, connects } = this.state;
        this.state = state;
        if (state.resets !== resets) {this.reset();}
        if (state.connects !== connects) {
            void Promise.resolve().then(() => this.disposed ? undefined : this.connectedHandler?.()).catch(error => {
                console.error('[whatsapp-messaging] Reconnect callback failed:', error);
            });
        }
    }

    /** An inbound message. One of a connection that was reset since is dropped. */
    received({ resets, images, ...message }: FrontMessage): void {
        if (this.disposed || resets !== this.state.resets) {return;}
        const inbound: InboundWAMessage = images.length ? { ...message, images: images.map(image => this.image(image)) } : message;
        // The router keeps the order and reports its own failures.
        void Promise.resolve(this.messageHandler?.(inbound, this.lifetime.signal)).catch(() => undefined);
    }

    private reset(): void {
        this.lifetime.abort();
        this.lifetime = new AbortController();
        this.resetHandler?.();
    }

    private image({ id, mimeType }: { id: string; mimeType: string }): InboundImage {
        const lifetime = this.lifetime.signal;
        return {
            mimeType,
            download: async (options: ImageDownloadOptions) => {
                const { maxBytes } = options;
                const timeoutMs = Math.min(options.timeoutMs ?? MAX_IMAGE_WAIT_MS, MAX_IMAGE_WAIT_MS);
                if (![maxBytes, timeoutMs].every(limit => Number.isSafeInteger(limit) && limit > 0)) {
                    throw new RangeError('Invalid image download limits');
                }
                if (!isRasterImageMimeType(mimeType)) {throw new ImageDownloadError('unsupported');}
                const signal = options.signal ? AbortSignal.any([lifetime, options.signal]) : lifetime;
                const answer = await untilAborted(signal, () => this.channel.call<{ bytes: string } | { failure: ImageDownloadErrorCode }>(
                    'whatsapp', 'download-image', { id, maxBytes, timeoutMs }, timeoutMs + 5_000,
                ).catch(() => ({ failure: 'download' as const })));
                if ('failure' in answer) {throw new ImageDownloadError(answer.failure);}
                return Buffer.from(answer.bytes, 'base64');
            },
        };
    }

    private async call<T>(op: string, body: object = {}): Promise<T> {
        await this.configured;
        return this.run<T>(op, body);
    }

    private async run<T>(op: string, body: object): Promise<T> {
        const answer = await this.channel.call<{ state: FrontState } & ({ result: T } | { failure: Failure })>('whatsapp', op, body, CALL_TIMEOUT_MS);
        this.changed(answer.state);
        if ('failure' in answer) {throw failed(answer.failure);}
        return answer.result;
    }
}

/** What the connection in this process throws for `failure`. */
function failed(failure: Failure): Error {
    switch (failure.kind) {
        case 'not-connected': return new WhatsAppNotConnectedError();
        case 'messaging': return new MessagingError(failure.code, failure.delivery);
        case 'message': return new Error(failure.message);
    }
}

/** `run`'s answer, or `cancelled` as soon as `signal` ends. */
async function untilAborted<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    if (signal.aborted) {throw new ImageDownloadError('cancelled');}
    let stop = () => {};
    const aborted = new Promise<never>((_, reject) => {
        stop = () => reject(new ImageDownloadError('cancelled'));
        signal.addEventListener('abort', stop, { once: true });
    });
    try {
        return await Promise.race([run(), aborted]);
    } finally {
        signal.removeEventListener('abort', stop);
    }
}

/** What `coc-server`'s WhatsApp connection tells this server; nothing while Node owns it. */
export function whatsappFrontRegistration({ whatsapp }: { whatsapp: FrontWhatsApp | undefined }): FrontRegistration {
    return {
        events: {
            /** The connection's state after a change, as JSON text. */
            'whatsapp-state': { fields: ['state'], handle: ({ state }) => whatsapp?.changed(JSON.parse(state)) },
            /** A message that came in, as JSON text. */
            'whatsapp-message': { fields: ['message'], handle: ({ message }) => whatsapp?.received(JSON.parse(message)) },
        },
    };
}
