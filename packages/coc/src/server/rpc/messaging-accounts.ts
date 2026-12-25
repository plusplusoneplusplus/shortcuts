/**
 * The MessagingService methods for the account connected on a network such as
 * Slack or Telegram, on `messaging/account-chats-runtime.ts`. A workspace is a
 * team and its channels are that team's channels; {@link withAccount} sends
 * each request to the network it is about. The twin for `coc-server` is
 * `rust/server/src/services/messaging_accounts.rs` in coc-native.
 */

import { create } from '@bufbuild/protobuf';
import { timestampFromMs, type Timestamp } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import {
    accountIdPrefix, CHAT_NETWORKS, ChannelPostSchema, ChannelSchema, channelConversationId, ChatAttachmentSchema, ChatMessageSchema, ConversationChangedSchema, ConversationKind,
    ConversationReadSchema, ConversationSchema, networkOf, MessageDeletedSchema, MessageSearchHitSchema, MessagingAccountSchema,
    MessagingNotificationSchema, MessagingProvider, MessagingState, parseChannelConversationId, ReconcileSchema,
    NetworkStatusChangedSchema, TeamSchema, TextRangeSchema, TypingSchema, WatchMessagesResponseSchema,
    type ChatMessage, type Conversation, type MessagingService, type SendChatMessageRequest, type WatchMessagesRequest, type WatchMessagesResponse,
} from '@plusplusoneplusplus/coc-api';
import { MessagingError, type StoredConversation, type StoredMessage } from '@plusplusoneplusplus/coc-native';
import type { AccountChatsEvent, AccountChatsRuntime, AccountChatsState } from '../messaging/account-chats-runtime';
import { APIError } from '../errors';
import { toConnectError as apiErrorToConnect } from './api-error';
import { imagesOf, imageType, MAX_IMAGE_BYTES, mentionsOf, notifySettingsOf, policyOf, required, updatePaths, type NotifySettings } from './messaging-requests';

export const ACCOUNT_METHODS = [
    'getMessagingStatus', 'listConversations', 'listChatMessages', 'sendChatMessage', 'getChatImage', 'editChatMessage', 'deleteChatMessage',
    'setReaction', 'sendTyping', 'searchMessages', 'updateConversation', 'listTeams', 'listChannelPosts', 'listPostReplies', 'sendChannelMessage',
] as const;
export type AccountMethods = Pick<ServiceImpl<typeof MessagingService>, typeof ACCOUNT_METHODS[number]>;
export type AccountEvent = WatchMessagesResponse['event'];

/** Connected accounts, whichever process has them: one network's in this one, or every network's in `coc-server`. */
export interface AccountChats {
    readonly methods: AccountMethods;
    /** Unread messages of its accounts. */
    readonly totalUnread: number;
    isAbout(request: { provider?: MessagingProvider; conversationId?: string; teamId?: string }): boolean;
    setNotify(settings: NotifySettings): void | Promise<void>;
    subscribe(listener: (event: AccountEvent) => void): () => void;
    /** The state of each account, as events. */
    states(): AccountEvent[] | Promise<AccountEvent[]>;
}

const STATES: Record<AccountChatsState, MessagingState> = {
    'not-configured': MessagingState.NOT_CONFIGURED,
    'signed-out': MessagingState.SIGNED_OUT,
    connecting: MessagingState.CONNECTING,
    ready: MessagingState.READY,
};

const KINDS: Record<string, ConversationKind> = {
    direct: ConversationKind.DIRECT, group: ConversationKind.GROUP, self: ConversationKind.SELF,
};

const ERRORS: Partial<Record<MessagingError['code'], [Code, (name: string) => string]>> = {
    Authentication: [Code.Unauthenticated, name => `${name} no longer accepts this sign-in`],
    Permission: [Code.PermissionDenied, name => `${name} does not allow this`],
    NotFound: [Code.NotFound, name => `${name} could not find this conversation or message`],
    RateLimited: [Code.ResourceExhausted, name => `${name} is rate limiting requests; try again shortly`],
    Rejected: [Code.InvalidArgument, name => `${name} rejected the request`],
    Invalid: [Code.InvalidArgument, name => `${name} can't take this request`],
    SizeLimit: [Code.InvalidArgument, name => `This is too large for ${name}`],
    Unsupported: [Code.Unimplemented, name => `${name} does not support this`],
    Storage: [Code.Internal, name => `Could not read the saved ${name} messages`],
    Timeout: [Code.DeadlineExceeded, name => `${name} did not answer in time`],
};

/** A network's errors as Connect errors; never provider text. A write with an unknown outcome says so. */
function accountError(name: string, error: unknown): ConnectError {
    if (error instanceof ConnectError || error instanceof APIError) {return apiErrorToConnect(error);}
    const [code, message] = (error instanceof MessagingError ? ERRORS[error.code] : undefined) ?? [Code.Unavailable, () => `Could not reach ${name}`];
    const note = error instanceof MessagingError && error.delivery === 'Unknown' ? ' (it may have been delivered; not retried)' : '';
    return new ConnectError(message(name) + note, code);
}

function millis(ms: number | undefined): Timestamp | undefined {
    return ms === undefined || !Number.isFinite(ms) ? undefined : timestampFromMs(ms);
}

/** Message ids never contain a slash, so an attachment id can carry its message's. */
function parseAttachmentId(id: string): [messageId: string, attachmentId: string] {
    const at = id.indexOf('/');
    if (at < 1) {throw new ConnectError('attachment_id is not valid', Code.InvalidArgument);}
    return [id.slice(0, at), id.slice(at + 1)];
}

/** Conversation ids of the connected account, and its network's rows as API messages. */
class Mapper {
    constructor(private readonly runtime: AccountChatsRuntime) {}

    /** The workspace's team id, or the account's where there are none. */
    get teamId(): string {
        const { account } = this.runtime.status;
        return accountIdPrefix(this.runtime.network.id, account?.workspaceId || account?.userId || '');
    }

    id(conversationId: string, kind = this.runtime.chats.kind(conversationId)): string {
        return kind === 'channel' ? channelConversationId(this.teamId, conversationId) : `${this.teamId}/${conversationId}`;
    }

    /** The network's own id; fails for another account's. */
    native(id: string): string {
        const channel = parseChannelConversationId(id);
        if (channel) {return this.channel(channel.teamId, channel.channelId);}
        const prefix = `${this.teamId}/`;
        const conversation = id.startsWith(prefix) ? id.slice(prefix.length) : '';
        if (!conversation) {throw new ConnectError('conversation not found', Code.NotFound);}
        return conversation;
    }

    channel(teamId: string, channelId: string): string {
        if (required(teamId, 'team_id') !== this.teamId) {throw new ConnectError('team not found', Code.NotFound);}
        return required(channelId, 'channel_id');
    }

    message(m: StoredMessage, conversationId = this.id(m.conversationId)): ChatMessage {
        return create(ChatMessageSchema, {
            id: m.id, conversationId, threadRootId: this.runtime.network.threads ? m.replyTo ?? '' : '', replyToId: m.replyTo ?? '',
            senderId: m.authorId ?? '', senderName: m.authorName ?? '', fromMe: m.fromSelf,
            sentAt: millis(m.sentAtMs), editedAt: millis(m.editedAtMs), deleted: m.deleted, text: m.text,
            attachments: m.attachments.map(a => create(ChatAttachmentSchema, {
                id: a.id ? `${m.id}/${a.id}` : '', kind: a.kind, name: a.name ?? '', link: a.link ?? '',
            })),
        });
    }

    conversation(c: StoredConversation): Conversation {
        return create(ConversationSchema, {
            id: this.id(c.id, c.kind), kind: KINDS[c.kind], title: c.title ?? '', lastActivityAt: millis(c.lastActivityMs), unread: c.unread ?? false,
            lastMessage: c.lastMessage ? this.message(c.lastMessage, this.id(c.id, c.kind)) : undefined, muted: c.muted ?? false,
        });
    }
}

/** A live event as the messages stream carries it. */
function watchEvent(runtime: AccountChatsRuntime, e: AccountChatsEvent): AccountEvent {
    if (e.kind === 'state') {
        return { case: 'networkStatusChanged', value: create(NetworkStatusChangedSchema, { provider: providerOf(runtime), state: STATES[e.state] }) };
    }
    const map = new Mapper(runtime);
    switch (e.kind) {
        case 'messageAdded': return { case: 'messageAdded', value: map.message(e.message) };
        case 'messageEdited': return { case: 'messageEdited', value: map.message(e.message) };
        case 'messageDeleted': return { case: 'messageDeleted', value: create(MessageDeletedSchema, { conversationId: map.id(e.conversationId), messageId: e.messageId }) };
        case 'changed': return { case: 'conversationChanged', value: create(ConversationChangedSchema, { conversationId: map.id(e.conversationId) }) };
        case 'refreshed': return { case: 'reconcile', value: create(ReconcileSchema, { reason: 'synced' }) };
        case 'notify': {
            const { conversationId, messageId, title, sender, preview, reason, unread, atMs } = e.notification;
            return { case: 'notify', value: create(MessagingNotificationSchema, {
                conversationId: map.id(conversationId), messageId, title: title ?? '', senderName: sender ?? '', preview, reason, unread, sentAt: millis(atMs),
            }) };
        }
        case 'retract': return { case: 'retract', value: create(MessageDeletedSchema, { conversationId: map.id(e.conversationId), messageId: e.messageId }) };
        case 'clear': return { case: 'cleared', value: create(ConversationReadSchema, { conversationId: map.id(e.conversationId) }) };
        case 'typing': return { case: 'typing', value: create(TypingSchema, { conversationId: map.id(e.conversationId), userId: e.userId }) };
    }
}

function accountMethods(runtime: AccountChatsRuntime): AccountMethods {
    const map = new Mapper(runtime);
    const run = async <T>(work: () => Promise<T>): Promise<T> => {
        try { return await work(); } catch (error) { throw accountError(runtime.name, error); }
    };
    const send = (conversationId: string, { text, mentions, images, replyTo }: Pick<SendChatMessageRequest, 'text' | 'mentions' | 'images'> & { replyTo: string }) =>
        runtime.chats.send(conversationId, {
            text: images.length > 0 ? text : required(text.trim(), 'text'), mentions: mentionsOf(mentions), replyTo: replyTo || undefined,
            files: imagesOf(images),
        });
    return {
        getMessagingStatus() {
            const { state, account, error, settings } = runtime.status;
            return {
                state: STATES[state], error: error ?? '',
                account: account && create(MessagingAccountSchema, {
                    provider: providerOf(runtime), userId: account.userId, displayName: account.displayName, workspaceName: account.workspaceName,
                }),
                notifyPolicy: policyOf(settings),
            };
        },
        listConversations: () => run(async () => ({ conversations: (await runtime.chats.chats()).map(c => map.conversation(c)) })),
        listChatMessages: req => run(async () => {
            const id = map.native(required(req.conversationId, 'conversation_id'));
            if (req.threadRootId) {
                const thread = await runtime.chats.thread(id, req.threadRootId);
                return { messages: thread.reverse().map(m => map.message(m, req.conversationId)) };
            }
            const page = await runtime.chats.messages(id, req.pageToken || undefined);
            return { messages: page.messages.map(m => map.message(m, req.conversationId)), nextPageToken: page.next };
        }),
        sendChatMessage: req => run(async () => ({
            messageId: await send(map.native(required(req.conversationId, 'conversation_id')), {
                ...req, replyTo: req.threadRootId || req.quote?.messageId || '',
            }),
        })),
        getChatImage: req => run(async () => {
            const [messageId, attachmentId] = parseAttachmentId(required(req.attachmentId, 'attachment_id'));
            const data = await runtime.chats.download(map.native(required(req.conversationId, 'conversation_id')), messageId, attachmentId, MAX_IMAGE_BYTES);
            return { data: new Uint8Array(data), mimeType: imageType(data) };
        }),
        editChatMessage: req => run(async () => {
            await runtime.chats.edit(map.native(required(req.conversationId, 'conversation_id')), required(req.messageId, 'message_id'),
                { text: required(req.text, 'text'), mentions: mentionsOf(req.mentions) });
            return {};
        }),
        deleteChatMessage: req => run(async () => {
            await runtime.chats.delete(map.native(required(req.conversationId, 'conversation_id')), required(req.messageId, 'message_id'));
            return {};
        }),
        setReaction: req => run(async () => {
            const reaction = required(req.reaction, 'reaction');
            await runtime.chats.react(map.native(required(req.conversationId, 'conversation_id')), required(req.messageId, 'message_id'),
                reaction === 'like' ? '👍' : reaction);
            return {};
        }),
        sendTyping: req => run(async () => {
            if (runtime.network.typing) {await runtime.chats.setTyping(map.native(required(req.conversationId, 'conversation_id')));}
            return {};
        }),
        searchMessages: req => run(async () => {
            const query = required(req.query.trim(), 'query');
            if (req.limit < 0 || req.limit > 200) {throw new ConnectError('limit must be 1-200', Code.InvalidArgument);}
            const hits = await runtime.chats.search(query, {
                conversationId: req.conversationId ? map.native(req.conversationId) : undefined, limit: req.limit || 50,
            });
            return {
                hits: hits.map(h => create(MessageSearchHitSchema, {
                    conversationId: map.id(h.conversationId), messageId: h.messageId, sentAt: millis(h.sentAtMs), snippet: h.snippet,
                    highlights: h.highlights.map(([start, end]) => create(TextRangeSchema, { start, length: end - start })),
                })),
            };
        }),
        updateConversation: req => run(async () => {
            const paths = updatePaths(req);
            const id = map.native(req.conversationId);
            if (paths.has('read_message_id')) {await runtime.chats.markRead(id, req.readMessageId);}
            if (paths.has('viewed')) {runtime.chats.viewed(id);}
            if (paths.has('muted')) {runtime.setMuted(id, req.muted);}
            return {};
        }),
        listTeams: () => run(async () => {
            const { state, account } = runtime.status;
            if (state !== 'ready' || !account || !runtime.network.channels) {return { state: STATES[state] };}
            const channels = await runtime.chats.channels();
            return {
                state: MessagingState.READY,
                teams: [create(TeamSchema, {
                    id: map.teamId, name: account.workspaceName,
                    channels: channels.map(c => create(ChannelSchema, { id: c.id, teamId: map.teamId, name: c.title ?? '', unread: c.unread ?? false })),
                })],
            };
        }),
        listChannelPosts: req => run(async () => {
            const page = await runtime.chats.messages(map.channel(req.teamId, req.channelId), req.pageToken || undefined);
            const id = channelConversationId(req.teamId, req.channelId);
            return {
                posts: page.messages.map(m => create(ChannelPostSchema, { message: map.message(m, id), replyCount: m.replyCount ?? 0 })),
                nextPageToken: page.next,
            };
        }),
        listPostReplies: req => run(async () => {
            const postId = required(req.postId, 'post_id');
            const thread = await runtime.chats.thread(map.channel(req.teamId, req.channelId), postId);
            const id = channelConversationId(req.teamId, req.channelId);
            return { replies: thread.filter(m => m.id !== postId).map(m => map.message(m, id)) };
        }),
        sendChannelMessage: req => run(async () => ({
            messageId: await send(map.channel(req.teamId, req.channelId), { text: req.text, replyTo: req.replyToId, mentions: [], images: [] }),
        })),
    };
}

/** A network's account that this process has. */
export function accountChatsOf(runtime: AccountChatsRuntime): AccountChats {
    const provider = providerOf(runtime);
    return {
        methods: accountMethods(runtime),
        get totalUnread() { return runtime.totalUnread; },
        isAbout: req => req.provider === provider || [req.conversationId, req.teamId].some(id => networkOf(id ?? '') === runtime.network.id),
        setNotify: settings => runtime.setNotify(settings),
        subscribe: listener => runtime.subscribe(event => listener(watchEvent(runtime, event))),
        states: () => [watchEvent(runtime, { kind: 'state', state: runtime.status.state })],
    };
}

/**
 * `others` with the requests about the accounts answered by them. The
 * notification policy is one setting for the whole server, so all keep it.
 */
export function withAccount(others: ServiceImpl<typeof MessagingService>, accounts: AccountChats): ServiceImpl<typeof MessagingService> {
    const routed = Object.fromEntries(ACCOUNT_METHODS.map(name => [name,
        (req: Parameters<AccountChats['isAbout']>[0], context: HandlerContext) =>
            (accounts.isAbout(req) ? accounts.methods : others)[name](req as never, context)])) as unknown as AccountMethods;
    return {
        ...others, ...routed,
        updateConversation: async (req, context) => {
            const answer = await routed.updateConversation(req, context);
            if (!req.updateMask?.paths.includes('notify_policy') || !req.notifyPolicy) {return answer;}
            await accounts.setNotify(notifySettingsOf(req.notifyPolicy));
            return { notifyPolicy: req.notifyPolicy, ...answer };
        },
    };
}

/**
 * `service` without the requests about a network that has no chats here:
 * they are refused, or Teams would answer them with its own.
 */
export function refuseOtherNetworks(service: ServiceImpl<typeof MessagingService>): ServiceImpl<typeof MessagingService> {
    const checked = Object.fromEntries(ACCOUNT_METHODS.map(name => [name,
        async (req: Parameters<AccountChats['isAbout']>[0], context: HandlerContext) => {
            const { provider = MessagingProvider.UNSPECIFIED } = req;
            if (provider !== MessagingProvider.UNSPECIFIED && !Object.values(CHAT_NETWORKS).some(network => network.provider === provider)) {
                throw new ConnectError('this messaging provider has no chats in CoC', Code.InvalidArgument);
            }
            const id = req.conversationId || req.teamId || '';
            if (networkOf(id) === 'teams' && id.includes('/') && !id.startsWith('channel/')) {
                throw new ConnectError('the id is of no messaging network that CoC knows', Code.InvalidArgument);
            }
            return service[name](req as never, context);
        }])) as unknown as AccountMethods;
    return { ...service, ...checked };
}

type WatchMessages = (req: WatchMessagesRequest, context: HandlerContext) => AsyncIterable<WatchMessagesResponse>;

/** Live events a slow subscriber may fall behind by before it is told to read again instead. */
const MAX_BACKLOG = 500;

/** `others`' live events with the accounts' among them; the unread totals add up. */
export function withAccountEvents(others: WatchMessages, accounts: AccountChats): WatchMessages {
    return async function* (req, context) {
        let queue: AccountEvent[] = [];
        let answer: IteratorResult<WatchMessagesResponse> | undefined;
        let failure: { error: unknown } | undefined;
        let wake: () => void = () => undefined;
        const fail = (error: unknown) => { failure = { error }; };
        const unsubscribe = accounts.subscribe(event => {
            queue.push(event);
            if (queue.length > MAX_BACKLOG) {
                queue = [{ case: 'reconcile', value: create(ReconcileSchema, { reason: 'synced' }) }];
                readStates();
            }
            wake();
        });
        /** Puts the states before what waits. */
        const readStates = () => {
            Promise.resolve(accounts.states()).then(states => { queue.unshift(...states); }, fail).finally(() => wake());
        };
        const otherEvents = others(req, context)[Symbol.asyncIterator]();
        const pull = () => {
            answer = undefined;
            otherEvents.next().then(result => { answer = result; }, fail).finally(() => wake());
        };
        let othersUnread = 0;
        try {
            readStates();
            pull();
            for (;;) {
                const woken = new Promise<void>(resolve => { wake = resolve; });
                for (let event = queue.shift(); event; event = queue.shift()) {
                    if (event.case) {yield create(WatchMessagesResponseSchema, { event, totalUnread: othersUnread + accounts.totalUnread });}
                }
                if (failure) {throw failure.error;}
                if (!answer) {
                    await woken;
                    continue;
                }
                if (answer.done) {return;}
                othersUnread = answer.value.totalUnread;
                yield { ...answer.value, totalUnread: othersUnread + accounts.totalUnread };
                pull();
            }
        } finally {
            unsubscribe();
            void otherEvents.return?.();
        }
    };
}

function providerOf(runtime: AccountChatsRuntime): MessagingProvider {
    return CHAT_NETWORKS[runtime.network.id].provider;
}
