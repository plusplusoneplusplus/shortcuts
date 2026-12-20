import { validateWhatsAppMedia as nativeValidate, whatsAppMediaErrorMessage } from '@plusplusoneplusplus/coc-native';
import type { WhatsAppOutboundMedia } from './types';

/** Mirrors the Rust limit, `connector::media::WHATSAPP_MEDIA_MAX_BYTES`. */
export const WHATSAPP_MEDIA_MAX_BYTES = 10 * 1024 * 1024;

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

/** Pure decoded-byte validation for capture before any outbound message is attempted. */
export function validateWhatsAppMedia(media: WhatsAppOutboundMedia): void {
    const shapeOk = !!media && Buffer.isBuffer(media.bytes) && typeof media.filename === 'string'
        && typeof media.mimeType === 'string' && (media.caption === undefined || typeof media.caption === 'string');
    const code = shapeOk ? nativeValidate(media.bytes, media.filename, media.mimeType) : 'invalid';
    if (code) throw new WhatsAppMediaError(code);
}
