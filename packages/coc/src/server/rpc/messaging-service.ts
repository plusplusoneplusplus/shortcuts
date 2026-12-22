import { create } from '@bufbuild/protobuf';
import { timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import {
    ChatAttachmentSchema, ChatMessageSchema, ConversationKind, ConversationSchema, GroupAlerts, MessageSearchHitSchema, MessagingAccountSchema,
    MessagingNotificationSchema, TextRangeSchema, MessagingProvider, MessagingService, MessagingState, NotifyPolicySchema,
    WatchMessagesResponseSchema,
    type ChatAttachment, type ChatMention, type ChatMessage, type Conversation, type NotifyPolicy, type WatchMessagesRequest, type WatchMessagesResponse,
} from '@plusplusoneplusplus/coc-api';
import { TeamsOperationError } from '@plusplusoneplusplus/coc-native';
import type { StoredConversation, StoredMessage, TeamsIc3Chat, TeamsIc3Message } from '@plusplusoneplusplus/coc-native';
import {
    chatIdFromStore, storeConversationId,
    type TeamsChatsEvent, type TeamsChatsRuntime, type TeamsChatsSettings, type TeamsChatsState,
} from '../messaging/teams-chats-runtime';
import { channelHandlers, type MessagingChannelsDeps } from './messaging-channels';
import { createMessagingConnectionRpcs, type MessagingConnectionOps } from './messaging-connections';

export type MessagingServiceDeps = Pick<TeamsChatsRuntime,
    'status' | 'refreshStatus' | 'call' | 'isOwn' | 'isMuted' | 'pageToken' | 'cursor' | 'setMuted' | 'setPolicy' | 'viewed' | 'subscribe'
    | 'readStore' | 'requestSync' | 'backfill'>;

/** Messages per page read from the local store. */
const STORE_PAGE = 50;
/** Chats read from the local store in one list. */
const STORE_CHATS = 1000;
/** Page tokens for store pages start with this; Teams page tokens are UUIDs. */
const STORE_TOKEN = 'store:';

const SELF_CHAT = '48:notes';
/** Live events a slow messages subscription may fall behind by before it is sent a reconcile instead. */
const MAX_BACKLOG = 500;

const STATES: Record<TeamsChatsState, MessagingState> = {
    'not-configured': MessagingState.NOT_CONFIGURED,
    'signed-out': MessagingState.SIGNED_OUT,
    ready: MessagingState.READY,
};

const ERROR_CODES: Record<TeamsOperationError['code'], Code> = {
    configuration: Code.FailedPrecondition,
    unsupported: Code.Unimplemented,
    'invalid-target': Code.InvalidArgument,
    authentication: Code.Unauthenticated,
    'rate-limited': Code.ResourceExhausted,
    rejected: Code.PermissionDenied,
    timeout: Code.DeadlineExceeded,
    protocol: Code.Internal,
    network: Code.Unavailable,
    unavailable: Code.Unavailable,
};

function teamsMessage(deps: MessagingServiceDeps, m: TeamsIc3Message): ChatMessage {
    return create(ChatMessageSchema, {
        id: m.messageId,
        conversationId: m.chatId,
        threadRootId: m.rootMessageId ?? '',
        senderId: m.authorId ?? '',
        senderName: m.senderName ?? '',
        fromMe: deps.isOwn(m.authorId),
        sentAt: time(m.createdAt),
        editedAt: m.modifiedAt && m.modifiedAt !== m.createdAt ? time(m.modifiedAt) : undefined,
        deleted: m.deleted,
        text: m.text,
        html: m.untrustedHtml ?? '',
        truncated: m.textTruncated || m.htmlTruncated,
        mentionUserIds: m.mentionedUserIds ?? [],
        replyToId: m.quotedMessageId ?? '',
        attachments: m.attachments.map(a => attachment(a.attachmentId, a.kind, a.name, a.url)),
    });
}

function attachment(id: string | undefined, kind: string, name: string | undefined, link: string | undefined): ChatAttachment {
    return create(ChatAttachmentSchema, { id: id ?? '', kind, name: name ?? '', link: link ?? '' });
}

/** Inline images a send may carry, and the largest one. */
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function mentionsOf(mentions: ChatMention[]): { userId: string; displayName: string }[] {
    return mentions.map(m => ({ userId: required(m.userId, 'mentions.user_id'), displayName: required(m.displayName, 'mentions.display_name') }));
}

/** The image type the bytes start with, or '' when none Teams shows inline. */
export function imageType(data: Uint8Array): string {
    const starts = (...bytes: number[]) => bytes.every((b, i) => data[i] === b);
    if (starts(0x89, 0x50, 0x4e, 0x47)) {return 'image/png';}
    if (starts(0xff, 0xd8, 0xff)) {return 'image/jpeg';}
    if (starts(0x47, 0x49, 0x46, 0x38)) {return 'image/gif';}
    if (starts(0x52, 0x49, 0x46, 0x46) && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) {return 'image/webp';}
    return '';
}

function teamsWatchEvent(
    e: TeamsChatsEvent,
    message: (m: TeamsIc3Message) => ChatMessage,
): WatchMessagesResponse['event'] | undefined {
    switch (e.kind) {
        case 'messageAdded': return { case: 'messageAdded', value: message(e.message) };
        case 'messageEdited': return { case: 'messageEdited', value: message(e.message) };
        case 'messageDeleted': return { case: 'messageDeleted', value: { $typeName: 'coc.v1.MessageDeleted', conversationId: e.chatId, messageId: e.messageId } };
        case 'typing': return { case: 'typing', value: { $typeName: 'coc.v1.Typing', conversationId: e.chatId, userId: e.userId } };
        case 'changed': return { case: 'conversationChanged', value: { $typeName: 'coc.v1.ConversationChanged', conversationId: e.chatId, threadRootId: e.rootMessageId ?? '' } };
        case 'reconcile': return { case: 'reconcile', value: { $typeName: 'coc.v1.Reconcile', reason: e.reason } };
        case 'notify': return { case: 'notify', value: create(MessagingNotificationSchema, {
            conversationId: e.notification.chatId, messageId: e.notification.messageId, title: e.notification.title ?? '',
            senderName: e.notification.sender ?? '', preview: e.notification.preview, reason: e.notification.reason,
            unread: e.notification.unread, sentAt: time(e.notification.at),
        }) };
        case 'retract': return { case: 'retract', value: { $typeName: 'coc.v1.MessageDeleted', conversationId: e.chatId, messageId: e.messageId } };
        case 'clear': return { case: 'cleared', value: { $typeName: 'coc.v1.ConversationRead', conversationId: e.chatId } };
        case 'status': return { case: 'statusChanged', value: { $typeName: 'coc.v1.StatusChanged', state: STATES[e.state] } };
        default: return undefined;
    }
}

/** Teams live events for the messages target on EventService.Watch. */
export function createMessagingWatchHandler(
    deps: MessagingServiceDeps,
): (req: WatchMessagesRequest, context: HandlerContext) => AsyncIterable<WatchMessagesResponse> {
    return async function* (_req, context): AsyncGenerator<WatchMessagesResponse> {
        const queue: TeamsChatsEvent[] = [];
        let wake: (() => void) | undefined;
        let totalUnread = 0;
        const unsubscribe = deps.subscribe(e => {
            if (queue.length >= MAX_BACKLOG) {
                queue.length = 0;
                queue.push({ kind: 'reconcile', reason: 'overflow' });
            } else {
                queue.push(e);
            }
            wake?.();
        });
        const abort = () => wake?.();
        context.signal.addEventListener('abort', abort);
        try {
            yield create(WatchMessagesResponseSchema, {
                event: { case: 'statusChanged', value: { $typeName: 'coc.v1.StatusChanged', state: STATES[deps.status.state] } },
            });
            yield create(WatchMessagesResponseSchema, { event: { case: 'reconcile', value: { $typeName: 'coc.v1.Reconcile', reason: 'startup' } } });
            while (!context.signal.aborted) {
                const next = queue.shift();
                if (!next) {
                    await new Promise<void>(resolve => { wake = resolve; });
                    wake = undefined;
                    continue;
                }
                if ('totalUnread' in next) {totalUnread = next.totalUnread;}
                const mapped = teamsWatchEvent(next, m => teamsMessage(deps, m));
                if (mapped) {yield create(WatchMessagesResponseSchema, { event: mapped, totalUnread });}
            }
        } finally {
            context.signal.removeEventListener('abort', abort);
            unsubscribe();
        }
    };
}

/** Teams errors as Connect errors; never provider bodies. A write with an unknown outcome says so. */
export function toConnectError(error: unknown): ConnectError {
    if (error instanceof ConnectError) {return error;}
    if (error instanceof TeamsOperationError) {
        const note = error.outcome === 'unknown' ? ' (it may have been delivered; not retried)' : '';
        return new ConnectError(`${error.message}${note}`, ERROR_CODES[error.code] ?? Code.Internal);
    }
    return new ConnectError('Teams request failed', Code.Internal);
}

function time(value: string | undefined): Timestamp | undefined {
    if (!value) {return undefined;}
    const at = new Date(value);
    return Number.isNaN(at.getTime()) ? undefined : timestampFromDate(at);
}

function kindOf(chatId: string, kind: string | undefined): ConversationKind {
    if (chatId === SELF_CHAT) {return ConversationKind.SELF;}
    switch (kind) {
        case 'oneOnOne': return ConversationKind.DIRECT;
        case 'group': return ConversationKind.GROUP;
        case 'meeting': return ConversationKind.MEETING;
        default: return ConversationKind.UNSPECIFIED;
    }
}

function storeKind(chatId: string, kind: string): ConversationKind {
    if (chatId === SELF_CHAT || kind === 'self') {return ConversationKind.SELF;}
    switch (kind) {
        case 'direct': return ConversationKind.DIRECT;
        case 'group': return ConversationKind.GROUP;
        case 'meeting': return ConversationKind.MEETING;
        default: return ConversationKind.UNSPECIFIED;
    }
}

function millis(ms: number | undefined): Timestamp | undefined {
    return ms === undefined || !Number.isFinite(ms) ? undefined : timestampFromDate(new Date(ms));
}

/** A store page token: the oldest message shown, to read before. */
function storeToken(last: StoredMessage | undefined): string {
    return last ? `${STORE_TOKEN}${last.sentAtMs}:${last.id}` : '';
}

function parseStoreToken(token: string): { beforeMs: number; beforeId: string } {
    const rest = token.slice(STORE_TOKEN.length);
    const split = rest.indexOf(':');
    const beforeMs = Number(rest.slice(0, split));
    const beforeId = rest.slice(split + 1);
    if (split < 0 || !Number.isFinite(beforeMs) || !beforeId) {
        throw new ConnectError('page token is not valid; list again from the start', Code.InvalidArgument);
    }
    return { beforeMs, beforeId };
}

function required(value: string, name: string): string {
    if (!value) {throw new ConnectError(`${name} is required`, Code.InvalidArgument);}
    return value;
}

function groupsOf(alerts: GroupAlerts): TeamsChatsSettings['groups'] {
    return alerts === GroupAlerts.ALL ? 'all' : alerts === GroupAlerts.OFF ? 'off' : 'mentionsAndReplies';
}

function policyOf(settings: TeamsChatsSettings): NotifyPolicy {
    return create(NotifyPolicySchema, {
        groups: settings.groups === 'all' ? GroupAlerts.ALL : settings.groups === 'off' ? GroupAlerts.OFF : GroupAlerts.MENTIONS_AND_REPLIES,
        doNotDisturb: settings.doNotDisturb,
    });
}

/**
 * `connections` are the Teams/WhatsApp connection ops
 * (rpc/messaging-connections.ts). `options.channels`
 * serves the Teams channel RPCs; without it they are unimplemented.
 */
export function registerMessagingService(router: ConnectRouter, deps: MessagingServiceDeps, connections?: MessagingConnectionOps,
    options: { channels?: MessagingChannelsDeps } = {}): ServiceImpl<typeof MessagingService> {
    const message = (m: TeamsIc3Message): ChatMessage => teamsMessage(deps, m);
    const conversation = (c: TeamsIc3Chat): Conversation => create(ConversationSchema, {
        id: c.chatId,
        kind: kindOf(c.chatId, c.kind),
        title: c.title ?? '',
        lastActivityAt: time(c.lastActivity),
        unread: c.unread ?? false,
        lastMessage: c.lastMessage ? message(c.lastMessage) : undefined,
        muted: deps.isMuted(c.chatId),
    });
    const storedMessage = (m: StoredMessage, chatId: string): ChatMessage => create(ChatMessageSchema, {
        id: m.id,
        conversationId: chatId,
        senderId: m.authorId ?? '',
        senderName: m.authorName ?? '',
        fromMe: m.fromSelf || deps.isOwn(m.authorId),
        sentAt: millis(m.sentAtMs),
        editedAt: m.editedAtMs !== undefined && m.editedAtMs !== m.sentAtMs ? millis(m.editedAtMs) : undefined,
        deleted: m.deleted,
        text: m.text,
        html: m.html ?? '',
        replyToId: m.replyTo ?? '',
        attachments: m.attachments.map(a => attachment(a.id, a.kind, a.name, a.link)),
    });
    const storedConversation = (c: StoredConversation, chatId: string): Conversation => create(ConversationSchema, {
        id: chatId,
        kind: storeKind(chatId, c.kind),
        title: c.title ?? '',
        lastActivityAt: millis(c.lastActivityMs),
        unread: c.unread ?? false,
        lastMessage: c.lastMessage ? storedMessage(c.lastMessage, chatId) : undefined,
        muted: deps.isMuted(chatId),
    });
    /**
     * One page of a chat's stored history, newest first; reads older history
     * from Teams into the store first when the store runs out. `undefined`
     * when the store has nothing for the chat, so the caller asks Teams.
     */
    const storedPage = async (chatId: string, before?: { beforeMs: number; beforeId: string }) => {
        const id = storeConversationId(chatId);
        const read = () => deps.readStore((store, account) => store.messages(account, id, { limit: STORE_PAGE, ...before }));
        let rows = await read();
        if (rows === undefined || (rows.length === 0 && !before)) {return undefined;}
        if (rows.length < STORE_PAGE) {
            const added = await deps.backfill(chatId).catch(() => 0);
            if (added > 0) {rows = (await read()) ?? rows;}
        }
        return {
            messages: rows.map(m => storedMessage(m, chatId)),
            nextPageToken: rows.length === STORE_PAGE ? storeToken(rows.at(-1)) : '',
        };
    };
    const run = async <T>(work: () => Promise<T>): Promise<T> => {
        try { return await work(); } catch (error) { throw toConnectError(error); }
    };
    const impl: ServiceImpl<typeof MessagingService> = {
        ...createMessagingConnectionRpcs(connections),
        ...channelHandlers(options.channels),
        async getMessagingStatus() {
            await deps.refreshStatus();
            const status = deps.status;
            return {
                state: STATES[status.state],
                account: status.account ? create(MessagingAccountSchema, {
                    provider: MessagingProvider.TEAMS, userId: status.account.userId, displayName: status.account.displayName ?? '',
                }) : undefined,
                notifyPolicy: policyOf(status.settings),
                error: status.error ?? '',
            };
        },
        listConversations: req => run(async () => {
            deps.requestSync();
            if (!req.pageToken) {
                const stored = await deps.readStore((store, account) => store.conversations(account, STORE_CHATS));
                const chats = stored?.flatMap(c => {
                    const chatId = chatIdFromStore(c.id);
                    return chatId ? [storedConversation(c, chatId)] : [];
                });
                if (chats && chats.length > 0) {return { conversations: chats, nextPageToken: '' };}
            }
            const page = await deps.call(client => client.listChats(deps.cursor(req.pageToken)));
            return { conversations: page.items.map(conversation), nextPageToken: deps.pageToken(page.next) };
        }),
        listChatMessages: req => run(async () => {
            const chatId = required(req.conversationId, 'conversation_id');
            if (!req.threadRootId) {
                const before = req.pageToken.startsWith(STORE_TOKEN) ? parseStoreToken(req.pageToken) : undefined;
                if (before || !req.pageToken) {
                    const stored = await storedPage(chatId, before);
                    if (stored) {return stored;}
                    if (before) {return { messages: [], nextPageToken: '' };}
                    void deps.backfill(chatId).catch(() => 0);
                }
            }
            const cursor = deps.cursor(req.pageToken);
            const page = await deps.call(client => client.readMessages(chatId, { threadRootId: req.threadRootId || undefined, cursor }));
            return { messages: page.items.map(message), nextPageToken: deps.pageToken(page.next) };
        }),
        sendChatMessage: req => run(async () => {
            const chatId = required(req.conversationId, 'conversation_id');
            if (req.images.length > MAX_IMAGES) {throw new ConnectError(`at most ${MAX_IMAGES} images`, Code.InvalidArgument);}
            const images = req.images.map(image => {
                if (image.data.length === 0 || image.data.length > MAX_IMAGE_BYTES) {
                    throw new ConnectError('each image must be 1 byte to 10 MB', Code.InvalidArgument);
                }
                return { data: Buffer.from(image.data), filename: image.filename || 'image', mimeType: image.mimeType };
            });
            const text = images.length > 0 ? req.text : required(req.text, 'text');
            if (req.quote && req.threadRootId) {throw new ConnectError('quote is for chats, not threads', Code.InvalidArgument);}
            const quote = req.quote ? {
                messageId: required(req.quote.messageId, 'quote.message_id'),
                authorId: req.quote.senderId || undefined,
                authorName: req.quote.senderName,
                preview: req.quote.preview,
            } : undefined;
            const messageId = await deps.call(client => client.send(chatId, { text, html: req.html, mentions: mentionsOf(req.mentions) },
                req.threadRootId || undefined, undefined, { quote, images }));
            return { messageId };
        }),
        getChatImage: req => run(async () => {
            required(req.conversationId, 'conversation_id');
            const attachmentId = required(req.attachmentId, 'attachment_id');
            const data = await deps.call(client => client.downloadImage(attachmentId));
            return { data: new Uint8Array(data), mimeType: imageType(data) };
        }),
        editChatMessage: req => run(async () => {
            const chatId = required(req.conversationId, 'conversation_id');
            const messageId = required(req.messageId, 'message_id');
            const text = required(req.text, 'text');
            await deps.call(client => client.edit(chatId, messageId, { text, html: req.html, mentions: mentionsOf(req.mentions) }));
            return {};
        }),
        deleteChatMessage: req => run(async () => {
            const chatId = required(req.conversationId, 'conversation_id');
            const messageId = required(req.messageId, 'message_id');
            await deps.call(client => client.delete(chatId, messageId));
            return {};
        }),
        setReaction: req => run(async () => {
            const chatId = required(req.conversationId, 'conversation_id');
            const messageId = required(req.messageId, 'message_id');
            const reaction = required(req.reaction, 'reaction');
            await deps.call(client => client.react(chatId, messageId, reaction));
            return {};
        }),
        sendTyping: req => run(async () => {
            const chatId = required(req.conversationId, 'conversation_id');
            await deps.call(client => client.typing(chatId));
            return {};
        }),
        searchMessages: req => run(async () => {
            const query = req.query.trim();
            if (!query) {throw new ConnectError('query is required', Code.InvalidArgument);}
            if (req.limit < 0 || req.limit > 200) {throw new ConnectError('limit must be 1-200', Code.InvalidArgument);}
            const conversation = req.conversationId ? storeConversationId(req.conversationId) : undefined;
            const hits = await deps.readStore((store, account) =>
                store.search(account, query, { conversationId: conversation, limit: req.limit || 50 })) ?? [];
            return {
                hits: hits.flatMap(h => {
                    const chatId = chatIdFromStore(h.conversationId);
                    return chatId ? [create(MessageSearchHitSchema, {
                        conversationId: chatId, messageId: h.messageId, sentAt: millis(h.sentAtMs), snippet: h.snippet,
                        highlights: h.highlights.map(([start, end]) => create(TextRangeSchema, { start, length: end - start })),
                    })] : [];
                }),
            };
        }),
        updateConversation: req => run(async () => {
            const paths = req.updateMask?.paths ?? [];
            if (paths.length === 0) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            for (const path of paths) {
                if (!['read_message_id', 'viewed', 'muted', 'notify_policy'].includes(path)) {
                    throw new ConnectError(`field ${path} can't be updated`, Code.InvalidArgument);
                }
            }
            const chatId = paths.some(path => path !== 'notify_policy')
                ? required(req.conversationId, 'conversation_id')
                : req.conversationId;
            const readMessageId = paths.includes('read_message_id') ? required(req.readMessageId, 'read_message_id') : '';
            if (paths.includes('viewed') && !req.viewed) {throw new ConnectError('viewed must be true', Code.InvalidArgument);}
            const notifyPolicy = req.notifyPolicy;
            if (paths.includes('notify_policy') && !notifyPolicy) {throw new ConnectError('notify_policy is required', Code.InvalidArgument);}
            for (const path of paths) {
                switch (path) {
                    case 'read_message_id':
                        await deps.call(client => client.markRead(chatId, readMessageId));
                        break;
                    case 'viewed':
                        deps.viewed(chatId);
                        break;
                    case 'muted':
                        deps.setMuted(chatId, req.muted);
                        break;
                    case 'notify_policy': {
                        if (!notifyPolicy) {throw new ConnectError('notify_policy is required', Code.InvalidArgument);}
                        deps.setPolicy({ groups: groupsOf(notifyPolicy.groups), doNotDisturb: notifyPolicy.doNotDisturb });
                        break;
                    }
                }
            }
            return { notifyPolicy: paths.includes('notify_policy') ? policyOf(deps.status.settings) : undefined };
        }),
    };
    router.service(MessagingService, impl);
    return impl;
}
