import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import {
    ChannelPostSchema, ChannelSchema, ChatMessageSchema, ConversationKind, TeamSchema, GroupAlerts, ConversationSchema, MessageSearchHitSchema, MessagingState, TextRangeSchema,
    WatchMessagesResponseSchema,
    type ChatMessage, type WatchMessagesResponse,
} from '@plusplusoneplusplus/coc-api';
import { Highlighted, MessagesView, useMessagesUnread } from '../../../../src/react/features/messages/MessagesView';
import {
    channelRouteId, MessagingStore, parseChannelRouteId, rpcBaseUrl, type MessagingClient,
} from '../../../../src/react/features/messages/messagingStore';
import { parseShellRoute, messagesChatHash } from '../../../../src/react/features/projects-shell/projectsModel';

const DM = '19:alex@unq.gbl.spaces';
const at = (minute: number) => timestampFromDate(new Date(Date.UTC(2026, 11, 13, 7, minute)));
const message = (id: string, text: string, fromMe = false, minute = 0): ChatMessage => create(ChatMessageSchema, {
    id, conversationId: DM, senderId: fromMe ? 'me' : 'alex', senderName: fromMe ? 'Me' : 'Alex Kim', fromMe, text, sentAt: at(minute),
});

const TEAM = 'team-1';
const CHANNEL = '19:general@thread.tacv2';
const CHANNEL_ID = channelRouteId(TEAM, CHANNEL);
const post = (id: string, text: string, minute: number, extra: Partial<ChatMessage> = {}): ChatMessage => create(ChatMessageSchema, {
    id, conversationId: 'channel/x', senderId: 'sam', senderName: 'Sam Lee', text, sentAt: at(minute), ...extra,
});

function fakeClient(state = MessagingState.READY, channelsState = MessagingState.READY) {
    let push: ((response: WatchMessagesResponse) => void) | undefined;
    const pending: WatchMessagesResponse[] = [];
    const client = {
        getMessagingStatus: vi.fn(async () => ({ state, error: state === MessagingState.READY ? '' : 'Set the region', account: { displayName: 'Me' } })),
        listConversations: vi.fn(async () => ({
            conversations: [
                create(ConversationSchema, { id: '19:g@thread.v2', kind: ConversationKind.GROUP, title: 'Design review', lastActivityAt: at(1) }),
                create(ConversationSchema, { id: DM, kind: ConversationKind.DIRECT, unread: true, lastMessage: message('2', 'see you'), lastActivityAt: at(5) }),
            ],
            nextPageToken: '',
        })),
        listChatMessages: vi.fn(async () => ({ messages: [message('2', 'see you', false, 5), message('1', 'hi there', true, 1)], nextPageToken: '' })),
        sendChatMessage: vi.fn(async () => ({ messageId: '3' })),
        editChatMessage: vi.fn(async () => ({})),
        deleteChatMessage: vi.fn(async () => ({})),
        setReaction: vi.fn(async () => ({})),
        sendTyping: vi.fn(async () => ({})),
        updateConversation: vi.fn(async (req: { notifyPolicy?: unknown }) => ({ notifyPolicy: req.notifyPolicy })),
        searchMessages: vi.fn(async (req: { query: string }) => ({
            hits: req.query === 'nothing' ? [] : [create(MessageSearchHitSchema, {
                conversationId: DM, messageId: '1', sentAt: at(1), snippet: 'hi there friend',
                highlights: [create(TextRangeSchema, { start: 3, length: 5 })],
            })],
        })),
        listTeams: vi.fn(async () => ({
            state: channelsState,
            teams: channelsState === MessagingState.READY ? [create(TeamSchema, { id: TEAM, name: 'Engineering', channels: [
                create(ChannelSchema, { id: CHANNEL, teamId: TEAM, name: 'General' }),
                create(ChannelSchema, { id: 'c2', teamId: TEAM, name: 'Old', archived: true }),
            ] })] : [],
        })),
        listChannelPosts: vi.fn(async (req: { pageToken?: string }) => req.pageToken ? {
            posts: [create(ChannelPostSchema, { message: post('p0', 'oldest post', 1) })], nextPageToken: '',
        } : {
            posts: [
                create(ChannelPostSchema, { message: post('p2', 'second post', 20) }),
                create(ChannelPostSchema, {
                    message: post('p1', 'release is out', 10),
                    latestReplies: [post('r3', 'reply three', 13, { threadRootId: 'p1' }), post('r4', 'reply four', 14, { threadRootId: 'p1', fromMe: true })],
                    replyCount: 4,
                }),
            ],
            nextPageToken: 'graph:older',
        }),
        listPostReplies: vi.fn(async () => ({ replies: ['r1', 'r2', 'r3', 'r4'].map((id, i) => post(id, `reply ${id}`, 11 + i, { threadRootId: 'p1' })) })),
        sendChannelMessage: vi.fn(async () => ({ messageId: 'new' })),
        watchMessages: vi.fn(async function* (_req: unknown, options: { signal: AbortSignal }) {
            while (!options.signal.aborted) {
                const next = pending.shift() ?? await new Promise<WatchMessagesResponse | undefined>(resolve => {
                    push = r => resolve(r);
                    options.signal.addEventListener('abort', () => resolve(undefined), { once: true });
                });
                if (next) {yield next;}
            }
        }),
    };
    const emit = (event: WatchMessagesResponse['event'], totalUnread = 0) => {
        const response = create(WatchMessagesResponseSchema, { event, totalUnread });
        if (push) { const p = push; push = undefined; p(response); } else {pending.push(response);}
    };
    return { client, emit, store: new MessagingStore(client as unknown as MessagingClient) };
}

function Badge({ store }: { store: MessagingStore }) {
    const unread = useMessagesUnread(store);
    return <span data-testid="badge">{unread === null ? 'hidden' : unread}</span>;
}

describe('MessagesView', () => {
    afterEach(() => vi.restoreAllMocks());

    it('refreshes current messages on each startup reconcile, including a handoff restart', async () => {
        const { client, emit, store } = fakeClient();
        const stop = store.retain();
        try {
            await waitFor(() => expect(client.watchMessages).toHaveBeenCalledTimes(1));
            const before = client.listConversations.mock.calls.length;
            emit({ case: 'reconcile', value: { $typeName: 'coc.v1.Reconcile', reason: 'startup' } });
            await waitFor(() => expect(client.listConversations).toHaveBeenCalledTimes(before + 1));
            emit({ case: 'reconcile', value: { $typeName: 'coc.v1.Reconcile', reason: 'startup' } });
            await waitFor(() => expect(client.listConversations).toHaveBeenCalledTimes(before + 2));
        } finally { stop(); }
    });

    it('routes #messages and #messages/<chat>', () => {
        expect(parseShellRoute('#messages')).toEqual({ kind: 'messages', chatId: null });
        expect(parseShellRoute(messagesChatHash(DM))).toEqual({ kind: 'messages', chatId: DM });
        expect(rpcBaseUrl('/api')).toBe('');
        expect(rpcBaseUrl('http://127.0.0.1:4000/api')).toBe('http://127.0.0.1:4000');
    });

    it('explains when Teams chats are not set up and hides the badge', async () => {
        const { store } = fakeClient(MessagingState.NOT_CONFIGURED, MessagingState.NOT_CONFIGURED);
        render(<><MessagesView chatId={null} store={store} /><Badge store={store} /></>);
        await waitFor(() => expect(screen.getByTestId('messages-not-ready')).toHaveTextContent(/not set up/));
        expect(screen.getByTestId('badge')).toHaveTextContent('hidden');
    });

    it('lists chats newest first, opens one in time order and marks it read', async () => {
        const { store, client } = fakeClient();
        render(<><MessagesView chatId={DM} store={store} /><Badge store={store} /></>);
        const rows = await screen.findAllByTestId('messages-conversation');
        expect(rows.map(r => r.textContent)).toEqual([expect.stringContaining('Alex Kim'), expect.stringContaining('Design review')]);
        await waitFor(() => expect(screen.getAllByTestId('messages-message').map(m => m.textContent)).toEqual([
            expect.stringContaining('hi there'), expect.stringContaining('see you'),
        ]));
        await waitFor(() => expect(client.updateConversation).toHaveBeenCalledWith({
            conversationId: DM, readMessageId: '2', viewed: true, updateMask: { paths: ['read_message_id', 'viewed'] },
        }));
        expect(screen.queryByTestId('messages-unread-dot')).toBeNull();
        expect(screen.getByTestId('messages-chat-title')).toHaveTextContent('Alex Kim');
    });

    it('sends with Enter and shows live messages, typing and the unread total', async () => {
        const { store, client, emit } = fakeClient();
        render(<><MessagesView chatId={DM} store={store} /><Badge store={store} /></>);
        await screen.findAllByTestId('messages-message');
        const composer = screen.getByTestId('messages-composer');
        fireEvent.change(composer, { target: { value: 'on my way' } });
        fireEvent.keyDown(composer, { key: 'Enter' });
        await waitFor(() => expect(client.sendChatMessage).toHaveBeenCalledWith({ conversationId: DM, text: 'on my way' }));
        await waitFor(() => expect((composer as HTMLTextAreaElement).value).toBe(''));
        expect(client.sendTyping).toHaveBeenCalled();
        await waitFor(() => expect(client.watchMessages).toHaveBeenCalled());
        act(() => emit({ case: 'typing', value: { $typeName: 'coc.v1.Typing', conversationId: DM, userId: 'alex' } }));
        expect(await screen.findByTestId('messages-typing')).toHaveTextContent('Alex Kim is typing');
        act(() => emit({ case: 'messageAdded', value: message('9', 'live one', false, 10) }, 4));
        await waitFor(() => expect(screen.getAllByTestId('messages-message').at(-1)).toHaveTextContent('live one'));
        expect(screen.queryByTestId('messages-typing')).toBeNull();
        expect(screen.getByTestId('badge')).toHaveTextContent('4');
        act(() => emit({ case: 'messageDeleted', value: { $typeName: 'coc.v1.MessageDeleted', conversationId: DM, messageId: '9' } }, 3));
        await waitFor(() => expect(screen.getAllByTestId('messages-message').at(-1)).toHaveTextContent('This message was deleted'));
    });

    it('shows a send failure without clearing the composer', async () => {
        const { store, client } = fakeClient();
        client.sendChatMessage.mockRejectedValueOnce(Object.assign(new Error('x'), { rawMessage: 'Teams send timed out (it may have been delivered; not retried)' }));
        render(<MessagesView chatId={DM} store={store} />);
        await screen.findAllByTestId('messages-message');
        const composer = screen.getByTestId('messages-composer');
        fireEvent.change(composer, { target: { value: 'hello' } });
        fireEvent.click(screen.getByTestId('messages-send'));
        expect(await screen.findByTestId('messages-error')).toHaveTextContent(/may have been delivered/);
        expect((composer as HTMLTextAreaElement).value).toBe('hello');
    });

    it('edits and deletes own messages and mutes the chat', async () => {
        const { store, client } = fakeClient();
        render(<MessagesView chatId={DM} store={store} />);
        await screen.findAllByTestId('messages-message');
        fireEvent.click(screen.getByTestId('messages-edit'));
        const input = screen.getByTestId('messages-edit-input');
        fireEvent.change(input, { target: { value: 'hi again' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        await waitFor(() => expect(client.editChatMessage).toHaveBeenCalledWith({ conversationId: DM, messageId: '1', text: 'hi again' }));
        fireEvent.click(screen.getByTestId('messages-delete'));
        await waitFor(() => expect(client.deleteChatMessage).toHaveBeenCalledWith({ conversationId: DM, messageId: '1' }));
        fireEvent.click(screen.getByTestId('messages-mute'));
        await waitFor(() => expect(client.updateConversation).toHaveBeenCalledWith({
            conversationId: DM, muted: true, updateMask: { paths: ['muted'] },
        }));
        expect(await screen.findByTestId('messages-mute')).toHaveTextContent('Unmute');
        fireEvent.click(screen.getByTestId('messages-mute'));
        await waitFor(() => expect(client.updateConversation).toHaveBeenLastCalledWith({
            conversationId: DM, muted: false, updateMask: { paths: ['muted'] },
        }));
    });

    it('changes desktop notification settings', async () => {
        const { store, client } = fakeClient();
        render(<MessagesView chatId={null} store={store} />);
        fireEvent.click(await screen.findByTestId('messages-notify-settings'));
        fireEvent.change(screen.getByTestId('messages-group-alerts'), { target: { value: String(GroupAlerts.ALL) } });
        await waitFor(() => expect(client.updateConversation).toHaveBeenCalledWith({
            notifyPolicy: { groups: GroupAlerts.ALL, doNotDisturb: false }, updateMask: { paths: ['notify_policy'] },
        }));
        fireEvent.click(screen.getByTestId('messages-dnd'));
        await waitFor(() => expect(client.updateConversation).toHaveBeenLastCalledWith({
            notifyPolicy: { groups: GroupAlerts.ALL, doNotDisturb: true }, updateMask: { paths: ['notify_policy'] },
        }));
        expect(screen.getByTestId('messages-notify-settings')).toHaveTextContent('🔕');
    });

    it('searches saved messages, links hits to their chat, and clears on Escape', async () => {
        const { store, client } = fakeClient();
        render(<MessagesView chatId={null} store={store} />);
        await screen.findAllByTestId('messages-conversation');
        const box = screen.getByTestId('messages-search');
        fireEvent.change(box, { target: { value: ' there ' } });
        const hit = await screen.findByTestId('messages-search-hit');
        expect(client.searchMessages).toHaveBeenCalledWith({ query: 'there', limit: 50 });
        expect(hit).toHaveAttribute('href', messagesChatHash(DM));
        expect(hit).toHaveTextContent('Alex Kim');
        expect(hit.querySelector('mark')).toHaveTextContent('there');
        expect(screen.queryByTestId('messages-list')).toBeNull();
        fireEvent.change(box, { target: { value: 'nothing' } });
        expect(await screen.findByText('No saved messages match.')).toBeInTheDocument();
        fireEvent.keyDown(box, { key: 'Escape' });
        expect(await screen.findByTestId('messages-list')).toBeInTheDocument();
    });

    it('highlights by code point and skips bad ranges', () => {
        const { container } = render(<Highlighted text="😀ab cd" ranges={[{ start: 1, length: 2 }, { start: 2, length: 1 }, { start: 9, length: 1 }]} />);
        expect(Array.from(container.querySelectorAll('mark')).map(m => m.textContent)).toEqual(['ab']);
        expect(container.textContent).toBe('😀ab cd');
    });

    it('routes channel ids through the messages hash', () => {
        expect(parseShellRoute(messagesChatHash(CHANNEL_ID))).toEqual({ kind: 'messages', chatId: CHANNEL_ID });
        expect(parseChannelRouteId(CHANNEL_ID)).toEqual({ teamId: TEAM, channelId: CHANNEL });
        expect(parseChannelRouteId(DM)).toBeNull();
    });

    it('lists teams and channels under the chats and opens a channel with its posts and latest replies', async () => {
        const { store, client } = fakeClient();
        render(<MessagesView chatId={CHANNEL_ID} store={store} />);
        const channels = await screen.findAllByTestId('messages-channel');
        expect(channels.map(c => c.textContent)).toEqual([expect.stringContaining('General'), expect.stringContaining('Archived')]);
        expect(channels[0].getAttribute('href')).toBe(messagesChatHash(CHANNEL_ID));
        await waitFor(() => expect(screen.getAllByTestId('messages-post').map(p => p.textContent)).toEqual([
            expect.stringContaining('release is out'), expect.stringContaining('second post'),
        ]));
        expect(client.listChannelPosts).toHaveBeenCalledWith({ teamId: TEAM, channelId: CHANNEL });
        expect(screen.getByTestId('messages-chat-title')).toHaveTextContent('# General · Engineering');
        expect(screen.getAllByTestId('messages-reply').map(r => r.textContent)).toEqual([
            expect.stringContaining('reply three'), expect.stringContaining('You'),
        ]);
        fireEvent.click(screen.getByTestId('messages-show-replies'));
        await waitFor(() => expect(screen.getAllByTestId('messages-reply')).toHaveLength(4));
        expect(client.listPostReplies).toHaveBeenCalledWith({ teamId: TEAM, channelId: CHANNEL, postId: 'p1' });

        fireEvent.click(screen.getByTestId('messages-older-posts'));
        await waitFor(() => expect(screen.getAllByTestId('messages-post')[0]).toHaveTextContent('oldest post'));
        expect(client.listChannelPosts).toHaveBeenLastCalledWith({ teamId: TEAM, channelId: CHANNEL, pageToken: 'graph:older' });
    });

    it('starts posts and replies in a channel and shows failures', async () => {
        const { store, client } = fakeClient();
        render(<MessagesView chatId={CHANNEL_ID} store={store} />);
        await screen.findAllByTestId('messages-post');
        const composer = screen.getByTestId('messages-post-composer');
        fireEvent.change(composer, { target: { value: 'new topic' } });
        fireEvent.keyDown(composer, { key: 'Enter' });
        await waitFor(() => expect(client.sendChannelMessage).toHaveBeenCalledWith({ teamId: TEAM, channelId: CHANNEL, text: 'new topic', replyToId: '' }));
        await waitFor(() => expect((composer as HTMLTextAreaElement).value).toBe(''));

        fireEvent.click(screen.getAllByTestId('messages-reply-button')[0]);
        const reply = screen.getByTestId('messages-reply-input');
        fireEvent.change(reply, { target: { value: 'congrats' } });
        fireEvent.click(screen.getByTestId('messages-reply-send'));
        await waitFor(() => expect(client.sendChannelMessage).toHaveBeenCalledWith({ teamId: TEAM, channelId: CHANNEL, text: 'congrats', replyToId: 'p1' }));
        await waitFor(() => expect(screen.queryByTestId('messages-reply-input')).toBeNull());

        client.sendChannelMessage.mockRejectedValueOnce(Object.assign(new Error('x'), { rawMessage: 'Teams refused access to this team or channel' }));
        fireEvent.change(composer, { target: { value: 'again' } });
        fireEvent.click(screen.getByTestId('messages-post-send'));
        expect(await screen.findByTestId('messages-error')).toHaveTextContent(/refused access/);
        expect((composer as HTMLTextAreaElement).value).toBe('again');
    });

    it('refreshes the open channel every 30 seconds', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
            const { store, client } = fakeClient();
            render(<MessagesView chatId={CHANNEL_ID} store={store} />);
            await waitFor(() => expect(client.listChannelPosts).toHaveBeenCalledTimes(1));
            await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
            expect(client.listChannelPosts).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('shows channels when only Teams chats are not set up, and explains channel sign-in', async () => {
        const { store } = fakeClient(MessagingState.NOT_CONFIGURED);
        render(<><MessagesView chatId={null} store={store} /><Badge store={store} /></>);
        expect(await screen.findAllByTestId('messages-channel')).toHaveLength(2);
        expect(screen.getByTestId('messages-list')).toHaveTextContent(/not set up/);
        expect(screen.getByTestId('badge')).toHaveTextContent('0');

        const signedOut = fakeClient(MessagingState.READY, MessagingState.SIGNED_OUT);
        render(<MessagesView chatId={null} store={signedOut.store} />);
        expect(await screen.findByText(/Sign in to Teams in Settings > Messaging to see your channels/)).toBeTruthy();
    });
});
