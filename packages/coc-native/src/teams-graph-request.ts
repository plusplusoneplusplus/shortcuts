import { loadNativeSdksAddon, NativeAddonLoadError } from './loader';

export interface GraphMention {
    aadId: string;
    displayName: string;
}

interface RequestAddon {
    graphChannelMessagesUrl(base: string, teamId: string, channelId: string, rootId?: string): string;
    graphChatMessagesUrl(base: string, chatId: string): string;
    graphReactionUrl(base: string, teamId: string, channelId: string, messageId: string, replyTo?: string): string;
    graphMessagePayload(content: string, contentType: string, mentions?: GraphMention[]): string;
    graphPageUrl(base: string, teamId: string, channelId: string, rootId: string | undefined,
        nextLink: string | undefined, top: number, expandReplies: boolean): string | null;
    graphPageValid(pageJson: string): boolean;
    graphRetryAfterMs(header: string, nowMs: number): number | null;
}

function addon(): RequestAddon {
    const native = loadNativeSdksAddon() as Partial<RequestAddon>;
    if (typeof native.graphPageUrl !== 'function' || typeof native.graphRetryAfterMs !== 'function') {
        throw new NativeAddonLoadError(
            '@plusplusoneplusplus/coc-native: the SDK addon does not export the Teams Graph request rules.\n' +
                'The binary predates them — rebuild it with `npm run build:native:sdks -w packages/coc-native`.',
        );
    }
    return native as RequestAddon;
}

export const graphChannelMessagesUrl = (base: string, teamId: string, channelId: string, rootId?: string): string =>
    addon().graphChannelMessagesUrl(base, teamId, channelId, rootId);

export const graphChatMessagesUrl = (base: string, chatId: string): string => addon().graphChatMessagesUrl(base, chatId);

/** `setReaction` URL of a root message, or of the reply `messageId` under `replyTo`. */
export const graphReactionUrl = (base: string, teamId: string, channelId: string, messageId: string, replyTo?: string): string =>
    addon().graphReactionUrl(base, teamId, channelId, messageId, replyTo);

/** JSON body of a message post; mentions are numbered in order. */
export const graphMessagePayload = (content: string, contentType: string, mentions?: readonly GraphMention[]): unknown =>
    JSON.parse(addon().graphMessagePayload(content, contentType, mentions ? [...mentions] : undefined));

/** Page URL to fetch, or `null` when a next link leaves the expected collection. */
export const graphPageUrl = (base: string, teamId: string, channelId: string, rootId: string | undefined,
    nextLink: string | undefined, top: number, expandReplies: boolean): string | null =>
    addon().graphPageUrl(base, teamId, channelId, rootId, nextLink, top, expandReplies);

/** A Graph message-list response with every field the reader relies on. */
export const graphPageValid = (page: unknown): boolean => addon().graphPageValid(JSON.stringify(page) ?? 'null');

/** Retry-After as milliseconds, or `undefined` when absent or unreadable. */
export const graphRetryAfterMs = (header: string, nowMs = Date.now()): number | undefined =>
    addon().graphRetryAfterMs(header, nowMs) ?? undefined;

interface ImageAddon {
    graphDecodeHtmlEntities(value: string): string;
    graphChannelImageUrls(html: string, teamId: string, channelId: string, messageId: string,
        rootId: string | undefined, attachmentsJson: string | undefined): Array<string | null>;
}

function imageAddon(): ImageAddon {
    const native = loadNativeSdksAddon() as Partial<ImageAddon>;
    if (typeof native.graphChannelImageUrls !== 'function' || typeof native.graphDecodeHtmlEntities !== 'function') {
        throw new NativeAddonLoadError(
            '@plusplusoneplusplus/coc-native: the SDK addon does not export the Teams Graph image rules.\n' +
                'The binary predates them — rebuild it with `npm run build:native:sdks -w packages/coc-native`.',
        );
    }
    return native as ImageAddon;
}

/** `&amp; &quot; &apos; &nbsp; &lt; &gt;` and numeric references. */
export const graphDecodeHtmlEntities = (value: string): string => imageAddon().graphDecodeHtmlEntities(value);

/**
 * One entry per image of a channel message: the Graph URL to fetch, or `null`
 * when it cannot be fetched. Only hosted content of this message and
 * SharePoint file references qualify; duplicates are dropped.
 */
export function graphChannelImageUrls(
    html: string,
    context: { teamId: string; channelId: string; messageId: string; rootId?: string },
    attachments?: unknown,
): Array<string | null> {
    return imageAddon().graphChannelImageUrls(html, context.teamId, context.channelId, context.messageId,
        context.rootId, attachments === undefined ? undefined : JSON.stringify(attachments));
}
