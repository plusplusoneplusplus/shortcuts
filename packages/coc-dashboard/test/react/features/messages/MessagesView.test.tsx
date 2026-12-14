import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import {
    ChatMessageSchema, ConversationKind, GroupAlerts, ConversationSchema, MessageSearchHitSchema, MessagingState, TextRangeSchema,
    WatchMessagesResponseSchema,
    type ChatMessage, type WatchMessagesResponse,
} from '@plusplusoneplusplus/coc-api';
import { Highlighted, MessagesView, useMessagesUnread } from '../../../../src/react/features/messages/MessagesView';
import { MessagingStore, rpcBaseUrl, type MessagingClient } from '../../../../src/react/features/messages/messagingStore';
import { parseShellRoute, messagesChatHash } from '../../../../src/react/features/projects-shell/projectsModel';

const DM = '19:alex@unq.gbl.spaces';
const at = (minute: number) => timestampFromDate(new Date(Date.UTC(2026, 11, 13, 7, minute)));
const message = (id: string, text: string, fromMe = false, minute = 0): ChatMessage => create(ChatMessageSchema, {
    id, conversationId: DM, senderId: fromMe ? 'me' : 'alex', senderName: fromMe ? 'Me' : 'Alex Kim', fromMe, text, sentAt: at(minute),
});

function fakeClient(state = MessagingState.READY) {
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
        markRead: vi.fn(async () => ({})),
        searchMessages: vi.fn(async (req: { query: string }) => ({
            hits: req.query === 'nothing' ? [] : [create(MessageSearchHitSchema, {
                conversationId: DM, messageId: '1', sentAt: at(1), snippet: 'hi there friend',
                highlights: [create(TextRangeSchema, { start: 3, length: 5 })],
            })],
        })),
        viewConversation: vi.fn(async () => ({})),
        setConversationMuted: vi.fn(async () => ({})),
        updateNotifyPolicy: vi.fn(async (req: { notifyPolicy: unknown }) => ({ notifyPolicy: req.notifyPolicy })),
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

    it('routes #messages and #messages/<chat>', () => {
        expect(parseShellRoute('#messages')).toEqual({ kind: 'messages', chatId: null });
        expect(parseShellRoute(messagesChatHash(DM))).toEqual({ kind: 'messages', chatId: DM });
        expect(rpcBaseUrl('/api')).toBe('');
        expect(rpcBaseUrl('http://127.0.0.1:4000/api')).toBe('http://127.0.0.1:4000');
    });

    it('explains when Teams chats are not set up and hides the badge', async () => {
        const { store } = fakeClient(MessagingState.NOT_CONFIGURED);
        render(<><MessagesView chatId={null} store={store} /><Badge store={store} /></>);
        expect(await screen.findByTestId('messages-not-ready')).toHaveTextContent(/not set up/);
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
        await waitFor(() => expect(client.markRead).toHaveBeenCalledWith({ conversationId: DM, messageId: '2' }));
        expect(client.viewConversation).toHaveBeenCalledWith({ conversationId: DM });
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
        await waitFor(() => expect(client.setConversationMuted).toHaveBeenCalledWith({ conversationId: DM, muted: true }));
        expect(await screen.findByTestId('messages-mute')).toHaveTextContent('Unmute');
    });

    it('changes desktop notification settings', async () => {
        const { store, client } = fakeClient();
        render(<MessagesView chatId={null} store={store} />);
        fireEvent.click(await screen.findByTestId('messages-notify-settings'));
        fireEvent.change(screen.getByTestId('messages-group-alerts'), { target: { value: String(GroupAlerts.ALL) } });
        await waitFor(() => expect(client.updateNotifyPolicy).toHaveBeenCalledWith({ notifyPolicy: { groups: GroupAlerts.ALL, doNotDisturb: false } }));
        fireEvent.click(screen.getByTestId('messages-dnd'));
        await waitFor(() => expect(client.updateNotifyPolicy).toHaveBeenLastCalledWith({ notifyPolicy: { groups: GroupAlerts.ALL, doNotDisturb: true } }));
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
});
