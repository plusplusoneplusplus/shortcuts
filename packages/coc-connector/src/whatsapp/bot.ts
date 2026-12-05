/** Public WhatsApp bot API over the native messaging connector. */
import { WhatsAppConnector, MessagingError } from '@plusplusoneplusplus/coc-native';
import type { MessagingInboundMessage, MessagingRequestOptions, MessagingWhatsAppMetadata } from '@plusplusoneplusplus/coc-native';
import type { BotOptions, BotStatus, InboundWAMessage, WhatsAppOutboundMedia } from './types';
import type { ConnectorStatus, MessagingConnector, MessagingTarget, SendOptions } from '../core';
import { createNativeWhatsAppImage } from './inbound-image';
import { validateWhatsAppMedia, WhatsAppMediaError } from './outbound-media';

function botStatus(status: ConnectorStatus): BotStatus {
    switch (status) {
        case 'pairing': return 'qr-pending';
        case 'busy': return 'creating-group';
        case 'authenticating': return 'connecting';
        case 'error': return 'disconnected';
        default: return status;
    }
}

/** Fail closed when own-message or conversation evidence is missing or inconsistent. */
function metadata(message: MessagingInboundMessage): MessagingWhatsAppMetadata | undefined {
    const value = message.raw;
    if (!value || typeof value !== 'object') return;
    const data = value as Partial<MessagingWhatsAppMetadata>;
    if (typeof data.chatJid !== 'string' || !data.chatJid || data.chatJid !== message.conversationId
        || data.senderJid !== data.chatJid || typeof data.fromMe !== 'boolean'
        || (data.participantJid != null && typeof data.participantJid !== 'string')) return;
    return { chatJid: data.chatJid, senderJid: data.senderJid, fromMe: data.fromMe,
        participantJid: data.participantJid ?? undefined };
}

export class WhatsAppBot implements MessagingConnector {
    readonly provider = 'whatsapp';
    private connector: WhatsAppConnector | null = null;
    private lifetime = new AbortController();
    private epoch = 0;
    private lifecycle: Promise<void> = Promise.resolve();
    private _status: BotStatus = 'disconnected';
    private _lastQR: string | null = null;
    private _lastError: string | null = null;

    constructor(private readonly opts: BotOptions) {}

    /** Revoke callbacks immediately; serialize cleanup before opening the same auth store. */
    start(request?: MessagingRequestOptions): Promise<void> {
        const epoch = ++this.epoch;
        this.lifetime.abort();
        this.lifetime = new AbortController();
        const signal = this.lifetime.signal;
        const previous = this.connector;
        this.connector = null;
        this._lastQR = null;
        this._lastError = null;
        const operation = this.lifecycle.catch(() => {}).then(async () => {
            let connector: WhatsAppConnector | undefined;
            const active = () => epoch === this.epoch && this.connector === connector && !signal.aborted;
            try {
                if (previous) { try { await previous.stop(); } finally { previous.dispose(); } }
                if (epoch !== this.epoch) return;
                connector = new WhatsAppConnector({
                    sessionDir: this.opts.sessionDir,
                    deviceName: this.opts.deviceName,
                    receiveImages: this.opts.receiveImages,
                    printQr: this.opts.printQR ?? true,
                    onStatusChange: status => {
                        if (!active()) return;
                        if (status === 'connected' || status === 'disconnected' || status === 'error') this._lastQR = null;
                        if (status === 'connected') this._lastError = null;
                        this.setStatus(botStatus(status));
                    },
                    onPairing: challenge => {
                        if (!active() || challenge.kind !== 'qr') return;
                        this._lastQR = challenge.code;
                        this._lastError = null;
                        this.setStatus('qr-pending');
                        // A status observer may synchronously stop or restart the bot.
                        if (active()) { try { void Promise.resolve(this.opts.onQR?.(challenge.code)).catch(() => {}); } catch {} }
                    },
                    onError: error => { if (active()) this._lastError = error.message; },
                    onMessage: async message => {
                        if (!active()) return;
                        const raw = metadata(message);
                        if (!raw || raw.chatJid === 'status@broadcast') return;
                        const images = this.opts.receiveImages ? message.images : undefined;
                        if (!message.text && !images?.length) return;
                        const inbound: InboundWAMessage = {
                            ...raw, messageId: message.messageId, text: message.text,
                            quotedMessageId: message.replyToId, senderName: message.senderName,
                            ...(images?.length ? { images: images.map(image => createNativeWhatsAppImage(image, signal)) } : {}),
                        };
                        try { await this.opts.onMessage(inbound); }
                        catch { /* Contain observers without logging messages or provider details. */ }
                    },
                });
                this.connector = connector;
                await connector.start({ ...request, signal: request?.signal ? AbortSignal.any([signal, request.signal]) : signal });
            } catch (error) {
                if (epoch === this.epoch) {
                    this.connector = null;
                    this._lastError = error instanceof MessagingError ? error.message : 'WhatsApp connection failed';
                    this.lifetime.abort();
                    this.setStatus('disconnected');
                    if (connector) {
                        try { await connector.stop(); } catch { /* Preserve the startup failure. */ }
                        finally { connector.dispose(); }
                    }
                }
                throw error;
            }
        });
        this.lifecycle = operation;
        this.setStatus('connecting');
        return operation;
    }

    stop(): Promise<void> {
        ++this.epoch;
        this.lifetime.abort();
        const connector = this.connector;
        this.connector = null;
        this._lastQR = null;
        const operation = this.lifecycle.catch(() => {}).then(async () => {
            if (connector) { try { await connector.stop(); } finally { connector.dispose(); } }
        });
        this.lifecycle = operation;
        this.setStatus('disconnected');
        return operation;
    }

    async send(jid: string, text: string, options?: SendOptions, request?: MessagingRequestOptions): Promise<string> {
        return this.requireConnector().send(jid, text, options, this.requestOptions(request));
    }
    async sendMedia(jid: string, media: WhatsAppOutboundMedia, options?: SendOptions, request?: MessagingRequestOptions): Promise<string> {
        validateWhatsAppMedia(media);
        if (!this.connector || !this.isConnected()) throw new WhatsAppMediaError('disconnected');
        // Keep native delivery and retry evidence intact. Never replay an uncertain write.
        return this.connector.sendMedia(jid, { ...media, mimeType: media.mimeType.toLowerCase() }, options, this.requestOptions(request));
    }
    async react(jid: string, messageId: string, emoji: string, request?: MessagingRequestOptions): Promise<void> {
        return this.requireConnector().react(jid, messageId, emoji, this.requestOptions({ timeoutMs: 5_000, ...request }));
    }
    async listGroups(request?: MessagingRequestOptions): Promise<Array<{ jid: string; name: string }>> {
        return this.requireConnector().listGroups(this.requestOptions(request));
    }
    async listTargets(request?: MessagingRequestOptions): Promise<MessagingTarget[]> {
        return this.requireConnector().listTargets(this.requestOptions(request));
    }
    async resolveTarget(spec: unknown, request?: MessagingRequestOptions): Promise<string> {
        return this.createGroup(String(spec), request);
    }
    async createGroup(name: string, request?: MessagingRequestOptions): Promise<string> {
        return this.requireConnector().createGroup(name, this.requestOptions(request));
    }
    isConnected(): boolean { return this._status === 'connected'; }
    getStatus(): ConnectorStatus {
        return this._status === 'qr-pending' ? 'pairing' : this._status === 'creating-group' ? 'busy' : this._status;
    }
    getNativeStatus(): BotStatus { return this._status; }
    getLastQR(): string | null { return this._lastQR; }
    getLastError(): string | null { return this._lastError; }
    getMirrorAccountKey(): string | undefined { return this.connector?.getMirrorAccountKey(); }

    private requestOptions(request?: MessagingRequestOptions): MessagingRequestOptions {
        return { ...request, signal: request?.signal
            ? AbortSignal.any([this.lifetime.signal, request.signal]) : this.lifetime.signal };
    }
    private requireConnector(): WhatsAppConnector {
        if (!this.connector) throw new MessagingError('Disconnected');
        return this.connector;
    }
    private setStatus(status: BotStatus): void {
        this._status = status;
        try { void Promise.resolve(this.opts.onStatusChange?.(status)).catch(() => {}); } catch {}
    }
}
