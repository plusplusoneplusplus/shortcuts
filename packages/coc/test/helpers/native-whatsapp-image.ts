import { Readable } from 'node:stream';
import { MessagingError, type MessagingInboundImage } from '@plusplusoneplusplus/coc-native';
import { downloadInboundImage, ImageDownloadError, type InboundImage } from '@plusplusoneplusplus/coc-connector';

/** Test stand-in for the image the native WhatsApp bot hands to consumers. */
export function createNativeWhatsAppImage(image: MessagingInboundImage, lifetime: AbortSignal): InboundImage {
    const mimeType = image.mimeType.split(';')[0].trim().toLowerCase();
    return {
        mimeType,
        download: options => downloadInboundImage(mimeType, async signal => {
            try {
                return Readable.from([await image.download({ ...options, timeoutMs: Math.min(options.timeoutMs ?? 30_000, 30_000), signal })]);
            } catch (error) {
                if (error instanceof MessagingError) {
                    const codes = { SizeLimit: 'size-limit', Unsupported: 'unsupported', Timeout: 'timeout',
                        Cancelled: 'cancelled', Permission: 'access-denied' } as const;
                    const code = codes[error.code as keyof typeof codes];
                    if (code) throw new ImageDownloadError(code);
                }
                throw new ImageDownloadError('download');
            }
        }, options, lifetime),
    };
}
