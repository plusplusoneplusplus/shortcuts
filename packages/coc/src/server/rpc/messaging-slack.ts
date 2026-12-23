/**
 * The MessagingService methods for the connected Slack account, on
 * `messaging/slack-chats-runtime.ts`. A workspace is a team and its channels
 * are that team's channels; {@link withSlack} sends each request to the
 * network it is about.
 */

import { create } from '@bufbuild/protobuf';
import { timestampFromMs, type Timestamp } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import {
    ChannelPostSchema, ChannelSchema, channelConversationId, ChatAttachmentSchema, ChatMessageSchema, ConversationChangedSchema, ConversationKind,
    ConversationReadSchema, ConversationSchema, isSlackId, MessageDeletedSchema, MessageSearchHitSchema, MessagingAccountSchema,
    MessagingNotificationSchema, MessagingProvider, MessagingState, parseChannelConversationId, ReconcileSchema, slackTeamId,
    NetworkStatusChangedSchema, TeamSchema, TextRangeSchema, WatchMessagesResponseSchema,
    type ChatMessage, type Conversation, type MessagingService, type SendChatMessageRequest, type WatchMessagesRequest, type WatchMessagesResponse,
} from '@plusplusoneplusplus/coc-api';
import { MessagingError, type StoredConversation, type StoredMessage } from '@plusplusoneplusplus/coc-native';
import type { SlackChatsEvent, SlackChatsRuntime, SlackChatsState } from '../messaging/slack-chats-runtime';
import { APIError } from '../errors';
import { toConnectError as apiErrorToConnect } from './api-error';
import { imagesOf, imageType, MAX_IMAGE_BYTES, mentionsOf, notifySettingsOf, policyOf, required, updatePaths } from './messaging-requests';

type SlackMethods = Pick<ServiceImpl<typeof MessagingService>,
    'getMessagingStatus' | 'listConversations' | 'listChatMessages' | 'sendChatMessage' | 'getChatImage' | 'editChatMessage' | 'deleteChatMessage'
    | 'setReaction' | 'sendTyping' | 'searchMessages' | 'updateConversation' | 'listTeams' | 'listChannelPosts' | 'listPostReplies' | 'sendChannelMessage'>;

const STATES: Record<SlackChatsState, MessagingState> = {
    'not-configured': MessagingState.NOT_CONFIGURED,
    'signed-out': MessagingState.SIGNED_OUT,
    connecting: MessagingState.CONNECTING,
    ready: MessagingState.READY,
};

const KINDS: Record<string, ConversationKind> = {
    direct: ConversationKind.DIRECT, group: ConversationKind.GROUP, self: ConversationKind.SELF,
};

const ERRORS: Partial<Record<MessagingError['code'], [Code, string]>> = {
    Authentication: [Code.Unauthenticated, 'Slack no longer accepts this sign-in'],
    Permission: [Code.PermissionDenied, 'Slack does not allow this'],
    NotFound: [Code.NotFound, 'Slack could not find this conversation or message'],
    RateLimited: [Code.ResourceExhausted, 'Slack is rate limiting requests; try again shortly'],
    Rejected: [Code.InvalidArgument, 'Slack rejected the request'],
    Invalid: [Code.InvalidArgument, 'Slack can\'t take this request'],
    SizeLimit: [Code.InvalidArgument, 'This is too large for Slack'],
    Unsupported: [Code.Unimplemented, 'Slack does not support this'],
    Storage: [Code.Internal, 'Could not read the saved Slack messages'],
    Timeout: [Code.DeadlineExceeded, 'Slack did not answer in time'],
};

/** Slack errors as Connect errors; never provider text. A write with an unknown outcome says so. */
export function slackError(error: unknown): ConnectError {
    if (error instanceof ConnectError || error instanceof APIError) {return apiErrorToConnect(error);}
    const [code, message] = (error instanceof MessagingError ? ERRORS[error.code] : undefined) ?? [Code.Unavailable, 'Could not reach Slack'];
    const note = error instanceof MessagingError && error.delivery === 'Unknown' ? ' (it may have been delivered; not retried)' : '';
    return new ConnectError(message + note, code);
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

/** Conversation ids of the connected workspace, and Slack's rows as API messages. */
class Mapper {
    constructor(private readonly slack: SlackChatsRuntime) {}

    get teamId(): string {
        return slackTeamId(this.slack.status.account?.workspaceId ?? '');
    }

    id(conversationId: string, kind = this.slack.chats.kind(conversationId)): string {
        return kind === 'channel' ? channelConversationId(this.teamId, conversationId) : `${this.teamId}/${conversationId}`;
    }

    /** Slack's own id; fails for another workspace's. */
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
            id: m.id, conversationId, threadRootId: m.replyTo ?? '', replyToId: m.replyTo ?? '',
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
function watchEvent(slack: SlackChatsRuntime, e: SlackChatsEvent): WatchMessagesResponse['event'] {
    if (e.kind === 'state') {
        return { case: 'networkStatusChanged', value: create(NetworkStatusChangedSchema, { provider: MessagingProvider.SLACK, state: STATES[e.state] }) };
    }
    const map = new Mapper(slack);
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
        // Typing is left out of the first version.
        default: return { case: undefined };
    }
}

function slackMethods(slack: SlackChatsRuntime): SlackMethods {
    const map = new Mapper(slack);
    const run = async <T>(work: () => Promise<T>): Promise<T> => {
        try { return await work(); } catch (error) { throw slackError(error); }
    };
    const send = (conversationId: string, { text, mentions, images, threadRootId }: Pick<SendChatMessageRequest, 'text' | 'mentions' | 'images' | 'threadRootId'>) =>
        slack.chats.send(conversationId, {
            text: images.length > 0 ? text : required(text.trim(), 'text'), mentions: mentionsOf(mentions), replyTo: threadRootId || undefined,
            files: imagesOf(images),
        });
    return {
        getMessagingStatus() {
            const { state, account, error, settings } = slack.status;
            return {
                state: STATES[state], error: error ?? '',
                account: account && create(MessagingAccountSchema, {
                    provider: MessagingProvider.SLACK, userId: account.userId, displayName: account.displayName, workspaceName: account.workspaceName,
                }),
                notifyPolicy: policyOf(settings),
            };
        },
        listConversations: () => run(async () => ({ conversations: (await slack.chats.chats()).map(c => map.conversation(c)) })),
        listChatMessages: req => run(async () => {
            const id = map.native(required(req.conversationId, 'conversation_id'));
            if (req.threadRootId) {
                const thread = await slack.chats.thread(id, req.threadRootId);
                return { messages: thread.reverse().map(m => map.message(m, req.conversationId)) };
            }
            const page = await slack.chats.messages(id, req.pageToken || undefined);
            return { messages: page.messages.map(m => map.message(m, req.conversationId)), nextPageToken: page.next };
        }),
        sendChatMessage: req => run(async () => ({
            messageId: await send(map.native(required(req.conversationId, 'conversation_id')), {
                ...req, threadRootId: req.threadRootId || req.quote?.messageId || '',
            }),
        })),
        getChatImage: req => run(async () => {
            const [messageId, attachmentId] = parseAttachmentId(required(req.attachmentId, 'attachment_id'));
            const data = await slack.chats.download(map.native(required(req.conversationId, 'conversation_id')), messageId, attachmentId, MAX_IMAGE_BYTES);
            return { data: new Uint8Array(data), mimeType: imageType(data) };
        }),
        editChatMessage: req => run(async () => {
            await slack.chats.edit(map.native(required(req.conversationId, 'conversation_id')), required(req.messageId, 'message_id'),
                { text: required(req.text, 'text'), mentions: mentionsOf(req.mentions) });
            return {};
        }),
        deleteChatMessage: req => run(async () => {
            await slack.chats.delete(map.native(required(req.conversationId, 'conversation_id')), required(req.messageId, 'message_id'));
            return {};
        }),
        setReaction: req => run(async () => {
            const reaction = required(req.reaction, 'reaction');
            await slack.chats.react(map.native(required(req.conversationId, 'conversation_id')), required(req.messageId, 'message_id'),
                reaction === 'like' ? '👍' : reaction);
            return {};
        }),
        // Slack has no typing call for a person's own account.
        sendTyping: () => ({}),
        searchMessages: req => run(async () => {
            const query = required(req.query.trim(), 'query');
            if (req.limit < 0 || req.limit > 200) {throw new ConnectError('limit must be 1-200', Code.InvalidArgument);}
            const hits = await slack.chats.search(query, {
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
            if (paths.has('read_message_id')) {await slack.chats.markRead(id, req.readMessageId);}
            if (paths.has('viewed')) {slack.chats.viewed(id);}
            if (paths.has('muted')) {slack.setMuted(id, req.muted);}
            return {};
        }),
        listTeams: () => run(async () => {
            const { state, account } = slack.status;
            if (state !== 'ready' || !account) {return { state: STATES[state] };}
            const channels = await slack.chats.channels();
            return {
                state: MessagingState.READY,
                teams: [create(TeamSchema, {
                    id: map.teamId, name: account.workspaceName,
                    channels: channels.map(c => create(ChannelSchema, { id: c.id, teamId: map.teamId, name: c.title ?? '', unread: c.unread ?? false })),
                })],
            };
        }),
        listChannelPosts: req => run(async () => {
            const page = await slack.chats.messages(map.channel(req.teamId, req.channelId), req.pageToken || undefined);
            const id = channelConversationId(req.teamId, req.channelId);
            return {
                posts: page.messages.map(m => create(ChannelPostSchema, { message: map.message(m, id), replyCount: m.replyCount ?? 0 })),
                nextPageToken: page.next,
            };
        }),
        listPostReplies: req => run(async () => {
            const postId = required(req.postId, 'post_id');
            const thread = await slack.chats.thread(map.channel(req.teamId, req.channelId), postId);
            const id = channelConversationId(req.teamId, req.channelId);
            return { replies: thread.filter(m => m.id !== postId).map(m => map.message(m, id)) };
        }),
        sendChannelMessage: req => run(async () => ({
            messageId: await send(map.channel(req.teamId, req.channelId), { text: req.text, threadRootId: req.replyToId, mentions: [], images: [] }),
        })),
    };
}

/**
 * `teams` with the requests about Slack answered by `slack`. The notification
 * policy is one setting for the whole server, so both keep it.
 */
export function withSlack(teams: ServiceImpl<typeof MessagingService>, slack: SlackChatsRuntime): ServiceImpl<typeof MessagingService> {
    const methods = slackMethods(slack);
    const routed = Object.fromEntries((Object.keys(methods) as (keyof SlackMethods)[]).map(name => [name,
        (req: { provider?: MessagingProvider; conversationId?: string; teamId?: string }, context: HandlerContext) =>
            (isAboutSlack(req) ? methods : teams)[name](req as never, context)])) as unknown as SlackMethods;
    return {
        ...teams, ...routed,
        updateConversation: async (req, context) => {
            const answer = await routed.updateConversation(req, context);
            if (!req.updateMask?.paths.includes('notify_policy') || !req.notifyPolicy) {return answer;}
            slack.setNotify(notifySettingsOf(req.notifyPolicy));
            return { notifyPolicy: req.notifyPolicy, ...answer };
        },
    };
}

type WatchMessages = (req: WatchMessagesRequest, context: HandlerContext) => AsyncIterable<WatchMessagesResponse>;

/** Live events a slow subscriber may fall behind by before it is told to read again instead. */
const MAX_BACKLOG = 500;

/** `teams`' live events with Slack's among them; the unread totals add up. */
export function withSlackEvents(teams: WatchMessages, slack: SlackChatsRuntime): WatchMessages {
    return async function* (req, context) {
        const queue = [watchEvent(slack, { kind: 'state', state: slack.status.state })];
        let answer: IteratorResult<WatchMessagesResponse> | undefined;
        let failure: { error: unknown } | undefined;
        let wake: () => void = () => undefined;
        const unsubscribe = slack.subscribe(event => {
            if (queue.length >= MAX_BACKLOG) {
                queue.splice(0, queue.length, watchEvent(slack, { kind: 'state', state: slack.status.state }), watchEvent(slack, { kind: 'refreshed' }));
            } else {
                queue.push(watchEvent(slack, event));
            }
            wake();
        });
        const teamsEvents = teams(req, context)[Symbol.asyncIterator]();
        const pull = () => {
            answer = undefined;
            teamsEvents.next().then(result => { answer = result; }, (error: unknown) => { failure = { error }; }).finally(() => wake());
        };
        let teamsUnread = 0;
        try {
            pull();
            for (;;) {
                const woken = new Promise<void>(resolve => { wake = resolve; });
                for (let event = queue.shift(); event; event = queue.shift()) {
                    if (event.case) {yield create(WatchMessagesResponseSchema, { event, totalUnread: teamsUnread + slack.totalUnread });}
                }
                if (failure) {throw failure.error;}
                if (!answer) {
                    await woken;
                    continue;
                }
                if (answer.done) {return;}
                teamsUnread = answer.value.totalUnread;
                yield { ...answer.value, totalUnread: teamsUnread + slack.totalUnread };
                pull();
            }
        } finally {
            unsubscribe();
            void teamsEvents.return?.();
        }
    };
}

function isAboutSlack(req: { provider?: MessagingProvider; conversationId?: string; teamId?: string }): boolean {
    return req.provider === MessagingProvider.SLACK || isSlackId(req.conversationId ?? '') || isSlackId(req.teamId ?? '');
}
