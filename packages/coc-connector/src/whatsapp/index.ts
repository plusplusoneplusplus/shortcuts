/**
 * WhatsApp connector — native transport with the existing bot API.
 */

export { WhatsAppBot } from './bot';
export type { InboundWAMessage, BotOptions, BotStatus, WhatsAppOutboundMedia } from './types';
export { WHATSAPP_MEDIA_MAX_BYTES, WhatsAppMediaError, validateWhatsAppMedia } from './outbound-media';
export type { WhatsAppMediaErrorCode } from './outbound-media';
export { formatWhatsAppOutbound, formatWhatsAppQuestion, chunkWhatsAppText, stripWhatsAppGlobalPrefix } from './message-utils';
export type { WhatsAppOutbound, WhatsAppQuestion } from './message-utils';
