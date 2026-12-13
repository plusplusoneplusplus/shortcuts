import { fromJsonString, toJsonString } from '@bufbuild/protobuf';
import { PairingPayloadSchema, type PairingPayload } from './gen/coc/v1/device_pb';

/** Prefix of every pairing QR code. */
export const PAIRING_QR_PREFIX = 'coc-pair:';

function toBase64Url(text: string): string {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (const b of bytes) {binary += String.fromCharCode(b);}
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): string {
    const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    return new TextDecoder().decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
}

/** The QR code text for a pairing: `coc-pair:` + base64url(PairingPayload as protobuf JSON). */
export function encodePairingQr(payload: PairingPayload): string {
    return PAIRING_QR_PREFIX + toBase64Url(toJsonString(PairingPayloadSchema, payload));
}

/** Read a pairing QR code; throws when it isn't one. */
export function decodePairingQr(text: string): PairingPayload {
    if (!text.startsWith(PAIRING_QR_PREFIX)) {throw new Error('not a CoC pairing code');}
    return fromJsonString(PairingPayloadSchema, fromBase64Url(text.slice(PAIRING_QR_PREFIX.length)));
}
