import { create } from '@bufbuild/protobuf';
import { timestampFromDate, timestampDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import {
    ChannelPostSchema, ChannelSchema, ChatAttachmentSchema, ChatMessageSchema, ConversationKind, TeamSchema, ConversationReadSchema, MessageDeletedSchema, ReconcileSchema, ConversationSchema, GroupAlerts, MessagingNotificationSchema, MessagingProvider,
    MessageSearchHitSchema, MessagingService, MessagingState, NetworkStatusChangedSchema, NotifyPolicySchema,
    type ChatMessage, type Conversation, type NotifyPolicy, type Team, type WatchMessagesRequest, type WatchMessagesResponse,
} from '../gen/coc/v1/messaging_pb';
import { TextRangeSchema } from '../gen/coc/v1/common_pb';
import { ACCOUNT_NETWORKS, accountIdPrefix, channelConversationId, CHAT_NETWORKS, networkOf, type AccountNetwork, type ChatNetwork } from '../conversation-ids';
import { snippetAround } from '../search';
import { createMockMessagingConnections } from './mock-messaging-connections';

const ME = 'user-me';
const MINUTE = 60_000;
const PAGE = 20;
const SLACK_TEAM = accountIdPrefix('slack', 'T0MOCK');
const TELEGRAM_CHAT = `${accountIdPrefix('telegram', '1000')}/u7`;
/** Replies shown under each channel post. */
const LATEST_REPLIES = 3;

type Event = WatchMessagesResponse['event'];

/** The network a request names; Teams when it names none. */
function networkFor(provider: MessagingProvider): ChatNetwork {
    return ACCOUNT_NETWORKS.find(network => CHAT_NETWORKS[network].provider === provider) ?? 'teams';
}

/**
 * Teams chats for the mock server: a few chats with history, and a reply from
 * the other person a moment after each message sent to a one-on-one chat, so
 * a client can see live messages and notifications without Teams. A small
 * Slack workspace and a Telegram chat appear once their account is `connected`.
 */
export class MockMessaging {
    readonly conversations: Conversation[];
    readonly messages: ChatMessage[];
    readonly teams: Team[];
    /** Channel posts and replies; replies carry thread_root_id. */
    readonly channelMessages: ChatMessage[];
    policy: NotifyPolicy = create(NotifyPolicySchema, { groups: GroupAlerts.MENTIONS_AND_REPLIES });
    private readonly unread = new Map<string, number>();
    private readonly listeners = new Set<(event: Event) => void>();
    private nextId = 1;
    /** The accounts that are connected; see the messaging connection RPCs. */
    readonly connected = new Set<ChatNetwork>(['teams']);

    constructor(now: Date = new Date(), private readonly replyDelayMs = 60) {
        const at = (minutesAgo: number) => timestampFromDate(new Date(now.getTime() - minutesAgo * MINUTE));
        const msg = (conversationId: string, id: string, minutesAgo: number, senderId: string, senderName: string, text: string) =>
            create(ChatMessageSchema, { id, conversationId, senderId, senderName, fromMe: senderId === ME, sentAt: at(minutesAgo), text });
        this.messages = [
            msg('19:alex@unq.gbl.spaces', '1001', 30, 'user-alex', 'Alex Kim', 'Are we still on for the review?'),
            msg('19:alex@unq.gbl.spaces', '1002', 28, ME, 'Me', 'Yes, 3pm works.'),
            msg('19:alex@unq.gbl.spaces', '1003', 5, 'user-alex', 'Alex Kim', 'Great, sending the invite now.'),
            msg('19:design@thread.v2', '2001', 120, 'user-sam', 'Sam Lee', 'New mocks are in the doc.'),
            msg('19:design@thread.v2', '2002', 90, ME, 'Me', 'Looks good, one comment on the header.'),
            msg('19:standup@thread.v2', '3001', 600, 'user-alex', 'Alex Kim', 'Notes from today are posted.'),
            msg('48:notes', '4001', 1440, ME, 'Me', 'Remember to renew the cert.'),
            msg(`${SLACK_TEAM}/D0JO`, '1790000000.000100', 12, 'U0JO', 'Jo Park', 'Lunch at noon?'),
            msg(TELEGRAM_CHAT, '11', 15, '7', 'Sam Lee', 'Train is late.'),
        ];
        const last = (id: string) => this.messages.filter(m => m.conversationId === id).at(-1);
        const conversation = (id: string, kind: ConversationKind, title: string, unread: boolean) => create(ConversationSchema, {
            id, kind, title, unread, lastMessage: last(id), lastActivityAt: last(id)?.sentAt,
        });
        this.conversations = [
            conversation('19:alex@unq.gbl.spaces', ConversationKind.DIRECT, '', true),
            conversation('19:design@thread.v2', ConversationKind.GROUP, 'Design review', false),
            conversation('19:standup@thread.v2', ConversationKind.MEETING, 'Daily standup', false),
            conversation('48:notes', ConversationKind.SELF, '', false),
            conversation(`${SLACK_TEAM}/D0JO`, ConversationKind.DIRECT, 'Jo Park', false),
            conversation(TELEGRAM_CHAT, ConversationKind.DIRECT, 'Sam Lee', false),
        ];
        this.unread.set('19:alex@unq.gbl.spaces', 1);
        const channel = (teamId: string, id: string, name: string, extra: { archived?: boolean; restricted?: boolean } = {}) =>
            create(ChannelSchema, { id, teamId, name, ...extra });
        this.teams = [
            create(TeamSchema, { id: 'team-eng', name: 'Engineering', description: 'Product engineering', channels: [
                channel('team-eng', '19:general@thread.tacv2', 'General'),
                channel('team-eng', '19:releases@thread.tacv2', 'Releases'),
                channel('team-eng', '19:oncall@thread.tacv2', 'On-call', { restricted: true }),
            ] }),
            create(TeamSchema, { id: 'team-design', name: 'Design', channels: [
                channel('team-design', '19:design-general@thread.tacv2', 'General'),
                channel('team-design', '19:old@thread.tacv2', 'Archive 2025', { archived: true }),
            ] }),
            create(TeamSchema, { id: SLACK_TEAM, name: 'Acme', channels: [channel(SLACK_TEAM, 'C0LAUNCH', 'launch')] }),
        ];
        const general = channelConversationId('team-eng', '19:general@thread.tacv2');
        const post = (id: string, minutesAgo: number, senderId: string, senderName: string, text: string, threadRootId = '') =>
            create(ChatMessageSchema, { id, conversationId: general, threadRootId, senderId, senderName, fromMe: senderId === ME,
                sentAt: at(minutesAgo), text });
        this.channelMessages = [
            post('c100', 300, 'user-sam', 'Sam Lee', 'Release 4.2 is tagged. Please test the installers.'),
            post('c101', 290, 'user-alex', 'Alex Kim', 'Mac build looks good.', 'c100'),
            post('c102', 280, ME, 'Me', 'Windows too.', 'c100'),
            post('c103', 270, 'user-sam', 'Sam Lee', 'Thanks both!', 'c100'),
            post('c104', 260, 'user-jo', 'Jo Park', 'Linux arm passes as well.', 'c100'),
            post('c200', 45, 'user-alex', 'Alex Kim', 'Heads up: CI runners are slow this afternoon.'),
            msg(channelConversationId(SLACK_TEAM, 'C0LAUNCH'), '1790000000.000200', 20, 'U0JO', 'Jo Park', 'Launch is on Thursday.'),
        ];
    }

    channelPosts(teamId: string, channelId: string): ChatMessage[] {
        const team = this.teams.find(t => t.id === teamId);
        if (!team?.channels.some(c => c.id === channelId)) {throw new ConnectError('channel not found', Code.NotFound);}
        const id = channelConversationId(teamId, channelId);
        return this.channelMessages.filter(m => m.conversationId === id);
    }

    addChannelMessage(teamId: string, channelId: string, text: string, replyToId = ''): ChatMessage {
        const existing = this.channelPosts(teamId, channelId);
        if (replyToId && !existing.some(m => m.id === replyToId && !m.threadRootId)) {
            throw new ConnectError('post not found', Code.NotFound);
        }
        const message = create(ChatMessageSchema, {
            id: `c${5000 + this.nextId++}`, conversationId: channelConversationId(teamId, channelId), threadRootId: replyToId,
            senderId: ME, senderName: 'Me', fromMe: true, sentAt: timestampFromDate(new Date()), text,
        });
        this.channelMessages.push(message);
        return message;
    }

    /** Whether an id belongs to the network a request names. */
    isOf(provider: MessagingProvider, id: string): boolean {
        const network = networkFor(provider);
        return this.connected.has(network) && networkOf(id) === network;
    }

    setConnected(network: AccountNetwork, connected: boolean): void {
        if (connected === this.connected.has(network)) {return;}
        if (connected) {this.connected.add(network);} else {this.connected.delete(network);}
        this.emit({ case: 'networkStatusChanged', value: create(NetworkStatusChangedSchema, {
            provider: CHAT_NETWORKS[network].provider, state: connected ? MessagingState.READY : MessagingState.NOT_CONFIGURED,
        }) });
    }

    conversation(id: string): Conversation {
        const found = this.conversations.find(c => c.id === id);
        if (!found) {throw new ConnectError(`conversation ${id} not found`, Code.NotFound);}
        return found;
    }

    message(conversationId: string, id: string): ChatMessage {
        const found = this.messages.find(m => m.conversationId === conversationId && m.id === id);
        if (!found) {throw new ConnectError(`message ${id} not found`, Code.NotFound);}
        return found;
    }

    totalUnread(): number {
        return [...this.unread.values()].reduce((a, b) => a + b, 0);
    }

    subscribe(listener: (event: Event) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    emit(event: Event): void {
        for (const listener of [...this.listeners]) {listener(event);}
    }

    /** Images sent to the mock, by attachment id. */
    readonly images = new Map<string, { data: Uint8Array; mimeType: string }>();

    add(conversationId: string, senderId: string, senderName: string, text: string, threadRootId = '',
        extras: Partial<Pick<ChatMessage, 'replyToId' | 'attachments' | 'mentionUserIds'>> = {}): ChatMessage {
        const conversation = this.conversation(conversationId);
        const message = create(ChatMessageSchema, {
            id: String(5000 + this.nextId++), conversationId, threadRootId, senderId, senderName, fromMe: senderId === ME,
            sentAt: timestampFromDate(new Date()), text, ...extras,
        });
        this.messages.push(message);
        conversation.lastMessage = message;
        conversation.lastActivityAt = message.sentAt;
        this.emit({ case: 'messageAdded', value: message });
        if (message.fromMe) {
            this.clear(conversationId);
            if (conversation.kind === ConversationKind.DIRECT) {
                setTimeout(() => this.incoming(conversationId, `Got it: ${text}`), this.replyDelayMs).unref?.();
            }
        }
        return message;
    }

    private incoming(conversationId: string, text: string): void {
        const message = this.add(conversationId, 'user-alex', 'Alex Kim', text);
        const conversation = this.conversation(conversationId);
        conversation.unread = true;
        const unread = (this.unread.get(conversationId) ?? 0) + 1;
        this.unread.set(conversationId, unread);
        if (conversation.muted || this.policy.doNotDisturb) {return;}
        this.emit({ case: 'notify', value: create(MessagingNotificationSchema, {
            conversationId, messageId: message.id, title: conversation.title, senderName: message.senderName,
            preview: text.slice(0, 140), reason: 'direct', unread, sentAt: message.sentAt,
        }) });
    }

    clear(conversationId: string): void {
        this.conversation(conversationId).unread = false;
        if (this.unread.delete(conversationId)) {
            this.emit({ case: 'cleared', value: create(ConversationReadSchema, { conversationId }) });
        }
    }
}

export function createMockMessagingWatch(
    state: MockMessaging,
): (req: WatchMessagesRequest, context: HandlerContext) => AsyncIterable<WatchMessagesResponse> {
    return async function* (_req, context) {
        const queue: Event[] = [{ case: 'reconcile', value: create(ReconcileSchema, { reason: 'startup' }) }];
        let wake: (() => void) | undefined;
        const unsubscribe = state.subscribe(event => { queue.push(event); wake?.(); });
        const aborted = new Promise<void>(resolve => context.signal.addEventListener('abort', () => resolve(), { once: true }));
        try {
            while (!context.signal.aborted) {
                while (queue.length > 0) {
                    yield { event: queue.shift()!, totalUnread: state.totalUnread() } as WatchMessagesResponse;
                }
                await Promise.race([new Promise<void>(resolve => { wake = resolve; }), aborted]);
            }
        } finally {
            unsubscribe();
        }
    };
}

function page<T>(items: T[], token: string): { items: T[]; next: string } {
    const start = token ? Number(token) : 0;
    if (!Number.isInteger(start) || start < 0) {throw new ConnectError('invalid page token', Code.InvalidArgument);}
    const next = start + PAGE < items.length ? String(start + PAGE) : '';
    return { items: items.slice(start, start + PAGE), next };
}

function required(value: string, name: string): string {
    if (!value) {throw new ConnectError(`${name} is required`, Code.InvalidArgument);}
    return value;
}

export function createMockMessagingService(state: MockMessaging): ServiceImpl<typeof MessagingService> {
    const newest = (a: ChatMessage, b: ChatMessage) =>
        (b.sentAt ? timestampDate(b.sentAt).getTime() : 0) - (a.sentAt ? timestampDate(a.sentAt).getTime() : 0);
    return {
        ...createMockMessagingConnections(state),
        getMessagingStatus({ provider }) {
            const network = networkFor(provider);
            const connected = state.connected.has(network);
            return {
                state: connected ? MessagingState.READY : MessagingState.NOT_CONFIGURED,
                account: connected ? {
                    provider: CHAT_NETWORKS[network].provider, userId: ME, displayName: 'Mock User', workspaceName: network === 'slack' ? 'Acme' : '',
                } : undefined,
                notifyPolicy: state.policy,
            };
        },
        listConversations: (req) => {
            const sorted = state.conversations.filter(c => state.isOf(req.provider, c.id)).sort((a, b) =>
                (b.lastActivityAt ? timestampDate(b.lastActivityAt).getTime() : 0) - (a.lastActivityAt ? timestampDate(a.lastActivityAt).getTime() : 0));
            const { items, next } = page(sorted, req.pageToken);
            return { conversations: items, nextPageToken: next };
        },
        listChatMessages: (req) => {
            state.conversation(required(req.conversationId, 'conversation_id'));
            const all = state.messages
                .filter(m => m.conversationId === req.conversationId)
                .filter(m => !req.threadRootId || m.id === req.threadRootId || m.threadRootId === req.threadRootId)
                .sort(newest);
            const { items, next } = page(all, req.pageToken);
            return { messages: items, nextPageToken: next };
        },
        searchMessages: (req) => {
            const query = req.query.trim();
            if (!query) {throw new ConnectError('query is required', Code.InvalidArgument);}
            const limit = req.limit > 0 ? Math.min(req.limit, 200) : 50;
            const hits = state.messages
                .filter(m => !m.deleted && (req.conversationId ? m.conversationId === req.conversationId : state.isOf(req.provider, m.conversationId)))
                .sort(newest)
                .flatMap(m => {
                    const found = snippetAround(m.text, query);
                    return found ? [create(MessageSearchHitSchema, {
                        conversationId: m.conversationId, messageId: m.id, sentAt: m.sentAt, snippet: found.snippet,
                        highlights: found.highlights.map(h => create(TextRangeSchema, h)),
                    })] : [];
                })
                .slice(0, limit);
            return { hits };
        },
        sendChatMessage: (req) => {
            if (req.images.length === 0) {required(req.text, 'text');}
            if (req.images.length > 10) {throw new ConnectError('at most 10 images', Code.InvalidArgument);}
            const attachments = req.images.map(image => {
                const id = `mock-image-${state.images.size + 1}`;
                state.images.set(id, { data: image.data, mimeType: image.mimeType });
                return create(ChatAttachmentSchema, { id, kind: 'image', name: image.filename });
            });
            const message = state.add(required(req.conversationId, 'conversation_id'), ME, 'Me', req.text, req.threadRootId, {
                replyToId: req.quote?.messageId ?? '', attachments, mentionUserIds: req.mentions.map(m => m.userId),
            });
            return { messageId: message.id };
        },
        getChatImage: (req) => {
            const image = state.images.get(required(req.attachmentId, 'attachment_id'));
            if (!image) {throw new ConnectError('image not found', Code.NotFound);}
            return { data: image.data, mimeType: image.mimeType };
        },
        editChatMessage: (req) => {
            const message = state.message(required(req.conversationId, 'conversation_id'), required(req.messageId, 'message_id'));
            if (!message.fromMe) {throw new ConnectError('only your own messages can be edited', Code.PermissionDenied);}
            message.text = req.text;
            message.editedAt = timestampFromDate(new Date());
            state.emit({ case: 'messageEdited', value: message });
            return {};
        },
        deleteChatMessage: (req) => {
            const message = state.message(required(req.conversationId, 'conversation_id'), required(req.messageId, 'message_id'));
            if (!message.fromMe) {throw new ConnectError('only your own messages can be deleted', Code.PermissionDenied);}
            message.deleted = true;
            message.text = '';
            state.emit({ case: 'messageDeleted', value: create(MessageDeletedSchema, { conversationId: message.conversationId, messageId: message.id }) });
            return {};
        },
        setReaction: (req) => { state.message(required(req.conversationId, 'conversation_id'), required(req.messageId, 'message_id')); required(req.reaction, 'reaction'); return {}; },
        sendTyping: (req) => { state.conversation(required(req.conversationId, 'conversation_id')); return {}; },
        updateConversation: (req) => {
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
            const policy = req.notifyPolicy;
            if (paths.includes('notify_policy') && !policy) {throw new ConnectError('notify_policy is required', Code.InvalidArgument);}
            for (const path of paths) {
                switch (path) {
                    case 'read_message_id':
                        state.message(chatId, readMessageId);
                        state.clear(chatId);
                        break;
                    case 'viewed':
                        state.clear(chatId);
                        break;
                    case 'muted':
                        state.conversation(chatId).muted = req.muted;
                        break;
                    case 'notify_policy':
                        if (!policy) {throw new ConnectError('notify_policy is required', Code.InvalidArgument);}
                        state.policy = create(NotifyPolicySchema, {
                            groups: policy.groups || GroupAlerts.MENTIONS_AND_REPLIES,
                            doNotDisturb: policy.doNotDisturb,
                        });
                        break;
                }
            }
            return { notifyPolicy: paths.includes('notify_policy') ? state.policy : undefined };
        },
        listTeams: ({ provider }) => ({
            state: state.connected.has(networkFor(provider)) ? MessagingState.READY : MessagingState.NOT_CONFIGURED,
            teams: state.teams.filter(team => state.isOf(provider, team.id)),
        }),
        listChannelPosts: (req) => {
            const all = state.channelPosts(required(req.teamId, 'team_id'), required(req.channelId, 'channel_id'));
            const roots = all.filter(m => !m.threadRootId).sort(newest);
            const { items, next } = page(roots, req.pageToken);
            return {
                posts: items.map(root => {
                    const replies = all.filter(m => m.threadRootId === root.id).sort(newest).reverse();
                    return create(ChannelPostSchema, { message: root, latestReplies: replies.slice(-LATEST_REPLIES), replyCount: replies.length });
                }),
                nextPageToken: next,
            };
        },
        listPostReplies: (req) => {
            const all = state.channelPosts(required(req.teamId, 'team_id'), required(req.channelId, 'channel_id'));
            const postId = required(req.postId, 'post_id');
            if (!all.some(m => m.id === postId && !m.threadRootId)) {throw new ConnectError('post not found', Code.NotFound);}
            return { replies: all.filter(m => m.threadRootId === postId).sort(newest).reverse() };
        },
        sendChannelMessage: (req) => {
            const text = required(req.text.trim(), 'text');
            const message = state.addChannelMessage(required(req.teamId, 'team_id'), required(req.channelId, 'channel_id'), text, req.replyToId);
            return { messageId: message.id };
        },
    };
}
