import type { Readable } from 'node:stream';

import {
    hasRasterImageSignature, imageDownloadErrorMessage, isRasterImageMimeType,
} from '@plusplusoneplusplus/coc-native';
import type { ImageDownloadOptions } from '@plusplusoneplusplus/coc-native';
export type {
    ImageDownloadOptions,
    MessagingInboundImage as InboundImage,
} from '@plusplusoneplusplus/coc-native';

export type ImageDownloadErrorCode = 'unsupported' | 'size-limit' | 'timeout' | 'cancelled' | 'download' | 'access-denied';

/** Safe to show to users: never includes provider bodies, URLs or credentials. */
export class ImageDownloadError extends Error {
    constructor(readonly code: ImageDownloadErrorCode) {
        super(imageDownloadErrorMessage(code));
        this.name = 'ImageDownloadError';
    }
}

export { isRasterImageMimeType, hasRasterImageSignature };

/** Bound acquisition and streaming together, including transports that stall before returning a stream. */
export async function downloadInboundImage(
    mimeType: string | (() => string),
    openStream: (signal: AbortSignal) => Promise<Readable>,
    options: ImageDownloadOptions,
    lifetimeSignal?: AbortSignal,
): Promise<Buffer> {
    const timeoutMs = Math.min(options.timeoutMs ?? 30_000, 30_000);
    if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0
        || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
        throw new RangeError('Invalid image download limits');
    }
    if (typeof mimeType === 'string' && !isRasterImageMimeType(mimeType)) {
        throw new ImageDownloadError('unsupported');
    }

    const controller = new AbortController();
    const cancel = () => controller.abort(new ImageDownloadError('cancelled'));
    const signals = [options.signal, lifetimeSignal].filter((s): s is AbortSignal => !!s);
    for (const signal of signals) {
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
    }
    const timer = setTimeout(() => controller.abort(new ImageDownloadError('timeout')), timeoutMs);
    let stream: Readable | undefined;
    let onAbort: () => void = () => {};
    try {
        controller.signal.throwIfAborted();
        const interrupted = new Promise<never>((_, reject) => {
            onAbort = () => { stream?.destroy(); reject(controller.signal.reason); };
            controller.signal.addEventListener('abort', onAbort, { once: true });
        });
        const download = (async () => {
            stream = await openStream(controller.signal);
            if (controller.signal.aborted) {
                stream.destroy();
                controller.signal.throwIfAborted();
            }
            const resolvedMime = typeof mimeType === 'string' ? mimeType : mimeType();
            if (!isRasterImageMimeType(resolvedMime)) throw new ImageDownloadError('unsupported');
            const chunks: Buffer[] = [];
            let size = 0;
            for await (const chunk of stream) {
                controller.signal.throwIfAborted();
                const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                size += data.length;
                if (size > options.maxBytes) throw new ImageDownloadError('size-limit');
                chunks.push(data);
            }
            controller.signal.throwIfAborted();
            const data = Buffer.concat(chunks, size);
            if (!hasRasterImageSignature(resolvedMime, data)) throw new ImageDownloadError('unsupported');
            return data;
        })();
        return await Promise.race([download, interrupted]);
    } catch (error) {
        if (error instanceof ImageDownloadError) throw error;
        throw new ImageDownloadError('download');
    } finally {
        clearTimeout(timer);
        for (const signal of signals) signal.removeEventListener('abort', cancel);
        controller.signal.removeEventListener('abort', onAbort);
        stream?.destroy();
        controller.abort();
    }
}
