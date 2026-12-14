// WhatsApp text layout and chunking live in Rust (`@plusplusoneplusplus/coc-native`'s
// connector capability); this module keeps the connector package's names for them.
import * as native from '@plusplusoneplusplus/coc-native';

export type WhatsAppOutbound = native.WhatsAppOutbound;
export type WhatsAppQuestion = native.WhatsAppQuestion;

export function formatWhatsAppOutbound(opts: WhatsAppOutbound): string {
    return native.formatWhatsAppOutbound(opts);
}

/** Phone-readable question: bold question, one option per line, then the reply hint. */
export function formatWhatsAppQuestion(q: WhatsAppQuestion): string {
    return native.formatWhatsAppQuestion(q);
}

/** Split on natural boundaries when possible, retaining every character of the message. */
export function chunkWhatsAppText(text: string, limit = 4096): string[] {
    return native.chunkWhatsAppText(text, limit);
}

/** Container bridge's account-wide session prefix, kept separate from CoC commands. */
export function stripWhatsAppGlobalPrefix(text: string): string | null {
    return native.stripWhatsAppGlobalPrefix(text);
}
