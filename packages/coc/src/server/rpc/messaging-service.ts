import { create } from '@bufbuild/protobuf';
import { timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    ChatMessageSchema, ConversationKind, ConversationSchema, GroupAlerts, MessagingAccountSchema, MessagingNotificationSchema,
    MessagingProvider, MessagingService, MessagingState, NotifyPolicySchema, WatchMessagesResponseSchema,
    type ChatMessage, type Conversation, type NotifyPolicy, type WatchMessagesResponse,
} from '@plusplusoneplusplus/coc-api';
import { TeamsOperationError } from '@plusplusoneplusplus/coc-connector/teams';
import type { TeamsIc3Chat, TeamsIc3Message } from '@plusplusoneplusplus/coc-native';
import type { TeamsChatsEvent, TeamsChatsRuntime, TeamsChatsSettings, TeamsChatsState } from '../messaging/teams-chats-runtime';

export type MessagingServiceDeps = Pick<TeamsChatsRuntime,
    'status' | 'refreshStatus' | 'call' | 'isOwn' | 'isMuted' | 'pageToken' | 'cursor' | 'setMuted' | 'setPolicy' | 'viewed' | 'subscribe'>;

const SELF_CHAT = '48:notes';
/** Live events a slow WatchMessages client may fall behind by before it is sent a reconcile instead. */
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

export function registerMessagingService(router: ConnectRouter, deps: MessagingServiceDeps): void {
    const message = (m: TeamsIc3Message & { senderName?: string }): ChatMessage => create(ChatMessageSchema, {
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
    });
    const conversation = (c: TeamsIc3Chat): Conversation => create(ConversationSchema, {
        id: c.chatId,
        kind: kindOf(c.chatId, c.kind),
        title: c.title ?? '',
        lastActivityAt: time(c.lastActivity),
        unread: c.unread ?? false,
        lastMessage: c.lastMessage ? message(c.lastMessage) : undefined,
        muted: deps.isMuted(c.chatId),
    });
    const run = async <T>(work: () => Promise<T>): Promise<T> => {
        try { return await work(); } catch (error) { throw toConnectError(error); }
    };
    const event = (e: TeamsChatsEvent): WatchMessagesResponse['event'] | undefined => {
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
    };

    const impl: ServiceImpl<typeof MessagingService> = {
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
            const page = await deps.call(client => client.listChats(deps.cursor(req.pageToken)));
            return { conversations: page.items.map(conversation), nextPageToken: deps.pageToken(page.next) };
        }),
        listChatMessages: req => run(async () => {
            const chatId = required(req.conversationId, 'conversation_id');
            const cursor = deps.cursor(req.pageToken);
            const page = await deps.call(client => client.readMessages(chatId, { threadRootId: req.threadRootId || undefined, cursor }));
            return { messages: page.items.map(message), nextPageToken: deps.pageToken(page.next) };
        }),
        sendChatMessage: req => run(async () => {
            const chatId = required(req.conversationId, 'conversation_id');
            const text = required(req.text, 'text');
            const messageId = await deps.call(client => client.send(chatId, { text, html: req.html }, req.threadRootId || undefined));
            return { messageId };
        }),
        editChatMessage: req => run(async () => {
            const chatId = required(req.conversationId, 'conversation_id');
            const messageId = required(req.messageId, 'message_id');
            const text = required(req.text, 'text');
            await deps.call(client => client.edit(chatId, messageId, { text, html: req.html }));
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
        removeReaction: req => run(async () => {
            const chatId = required(req.conversationId, 'conversation_id');
            const messageId = required(req.messageId, 'message_id');
            const reaction = required(req.reaction, 'reaction');
            await deps.call(client => client.unreact(chatId, messageId, reaction));
            return {};
        }),
        sendTyping: req => run(async () => {
            const chatId = required(req.conversationId, 'conversation_id');
            await deps.call(client => client.typing(chatId));
            return {};
        }),
        markRead: req => run(async () => {
            const chatId = required(req.conversationId, 'conversation_id');
            const messageId = required(req.messageId, 'message_id');
            await deps.call(client => client.markRead(chatId, messageId));
            return {};
        }),
        viewConversation: req => run(async () => {
            deps.viewed(required(req.conversationId, 'conversation_id'));
            return {};
        }),
        setConversationMuted: req => run(async () => {
            deps.setMuted(required(req.conversationId, 'conversation_id'), req.muted);
            return {};
        }),
        updateNotifyPolicy: req => run(async () => {
            const policy = req.notifyPolicy;
            if (!policy) {throw new ConnectError('notify_policy is required', Code.InvalidArgument);}
            deps.setPolicy({ groups: groupsOf(policy.groups), doNotDisturb: policy.doNotDisturb });
            return { notifyPolicy: policyOf(deps.status.settings) };
        }),
        async *watchMessages(_req, context): AsyncGenerator<WatchMessagesResponse> {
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
                    const mapped = event(next);
                    if (mapped) {yield create(WatchMessagesResponseSchema, { event: mapped, totalUnread });}
                }
            } finally {
                context.signal.removeEventListener('abort', abort);
                unsubscribe();
            }
        },
    };
    router.service(MessagingService, impl);
}
