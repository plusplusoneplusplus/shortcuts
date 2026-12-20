import { Readable } from 'node:stream';
import { graphChannelImageUrls, graphDecodeHtmlEntities } from '@plusplusoneplusplus/coc-native';
import { downloadInboundImage, ImageDownloadError, type InboundImage } from '../../core/inbound-image';
import type { GraphCredentialStore } from './graph-credential';

export const decodeGraphHtmlEntities = graphDecodeHtmlEntities;

/** Both hosted and file images resolve MIME from the authenticated binary response. */
function graphImage(url: string | undefined, credentials: GraphCredentialStore, lifetime: AbortSignal): InboundImage {
    let mimeType = '';
    return {
        get mimeType() { return mimeType; },
        download: options => {
            if (!url) return Promise.reject(new ImageDownloadError('unsupported'));
            return downloadInboundImage(() => mimeType, async signal => {
                const request = async (refresh = false) => {
                    const token = await credentials.get(signal, refresh);
                    signal.throwIfAborted();
                    return fetch(url, { method: 'GET', headers: { Authorization: `Bearer ${token}` },
                        redirect: 'error', signal });
                };
                let response = await request();
                if (response.status === 401 && !signal.aborted) {
                    await response.body?.cancel();
                    response = await request(true);
                }
                if (signal.aborted || response.status !== 200 || !response.body) {
                    await response.body?.cancel();
                    signal.throwIfAborted();
                    throw new ImageDownloadError(response.status === 403 ? 'access-denied' : 'download');
                }
                if (Number(response.headers.get('content-length')) > options.maxBytes) {
                    await response.body.cancel();
                    throw new ImageDownloadError('size-limit');
                }
                mimeType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
                return Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
            }, options, lifetime);
        },
    };
}

export function graphChannelImages(
    html: string,
    context: { teamId: string; channelId: string; messageId: string; rootId?: string },
    credentials: GraphCredentialStore,
    lifetime: AbortSignal,
    attachments?: unknown,
): InboundImage[] {
    return graphChannelImageUrls(html, context, attachments)
        .map(url => graphImage(url ?? undefined, credentials, lifetime));
}
