/** Slack and Telegram in the Messages view and their Admin cards, on the mock MessagingService. */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, createRouterTransport, type Client, type HandlerContext } from '@connectrpc/connect';
import { MessagingProvider, MessagingService, MessagingState, type WatchMessagesResponse } from '@plusplusoneplusplus/coc-api';
import { createMockMessagingService, createMockMessagingWatch, MockMessaging } from '@plusplusoneplusplus/coc-api/mock';
import { MessagesView } from '../../../../src/react/features/messages/MessagesView';
import { MessagingStore, setMessagingStoreForTests, type MessagingClient } from '../../../../src/react/features/messages/messagingStore';
import { SlackConnectionCard } from '../../../../src/react/admin/SlackConnectionCard';
import { TelegramConnectionCard } from '../../../../src/react/admin/TelegramConnectionCard';
import { SLACK_APP_MANIFEST } from '../../../../src/react/admin/slackAppManifest';

const rpc = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('../../../../src/react/api/rpc', async importOriginal => ({
    ...await importOriginal<object>(), createRpcClient: () => rpc.client,
}));

const provider = MessagingProvider.SLACK;
const DM = 'slack/T0MOCK/D0JO';
const LAUNCH = 'slack/T0MOCK/channel/C0LAUNCH';

let state: MockMessaging;
let client: Client<typeof MessagingService>;
let store: MessagingStore;
/** Whether Teams is set up. */
let teams: boolean;

beforeEach(() => {
    state = new MockMessaging(new Date(), 0);
    teams = true;
    const service = createMockMessagingService(state);
    client = createClient(MessagingService, createRouterTransport(router => {
        router.service(MessagingService, {
            ...service,
            getMessagingStatus: (req, context) => req.provider !== MessagingProvider.UNSPECIFIED || teams
                ? service.getMessagingStatus(req, context) : { state: MessagingState.NOT_CONFIGURED },
            listTeams: (req, context) => req.provider !== MessagingProvider.UNSPECIFIED || teams
                ? service.listTeams(req, context) : { state: MessagingState.NOT_CONFIGURED },
        });
    }));
    rpc.client = client;
    const watch = createMockMessagingWatch(state);
    store = new MessagingStore({
        ...client,
        watchMessages: (_req: unknown, options?: { signal?: AbortSignal }) =>
            watch({} as never, { signal: options?.signal ?? new AbortController().signal } as HandlerContext) as AsyncGenerator<WatchMessagesResponse>,
    } as unknown as MessagingClient);
    setMessagingStoreForTests(store);
});
afterEach(() => { setMessagingStoreForTests(undefined); vi.restoreAllMocks(); });

const connect = () => client.updateMessagingConnection({ provider, config: { token: 'xoxp-x', appToken: 'xapp-x' } });
const rows = () => screen.queryAllByTestId('messages-conversation').map(row => row.textContent ?? '');
const filter = (name: string) => screen.getAllByTestId('messages-filter').find(button => button.textContent === name)!;

describe('Slack in the Messages view', () => {
    it('shows nothing of Slack until an account is connected, then follows it live', async () => {
        render(<MessagesView chatId={null} store={store} />);
        await waitFor(() => expect(rows().length).toBeGreaterThan(0));
        const before = rows();
        expect(document.body.textContent).not.toContain('Slack');
        expect(screen.queryByTestId('messages-filter')).toBeNull();
        expect(screen.queryByTestId('messages-network')).toBeNull();

        await connect();
        await waitFor(() => expect(rows().some(row => row.includes('Jo Park'))).toBe(true));
        expect(rows()).toHaveLength(before.length + 1);
        expect(screen.getAllByTestId('messages-network').length).toBe(rows().length);
        expect(await within(screen.getByTestId('messages-slack')).findByTestId('messages-channel')).toHaveTextContent('launch');

        await client.updateMessagingConnection({ provider, config: { enabled: false } });
        await waitFor(() => expect(rows()).toEqual(before));
        expect(screen.queryByTestId('messages-filter')).toBeNull();
    });

    it('filters the list and the search by network', async () => {
        await connect();
        render(<MessagesView chatId={null} store={store} />);
        await waitFor(() => expect(rows().some(row => row.includes('Jo Park'))).toBe(true));
        const all = rows();
        fireEvent.click(filter('Slack'));
        expect(rows()).toEqual([expect.stringContaining('Jo Park')]);
        expect(screen.queryByTestId('messages-teams')).toBeNull();
        fireEvent.click(filter('Teams'));
        expect(rows()).toEqual(all.filter(row => !row.includes('Jo Park')));
        expect(screen.queryByTestId('messages-slack')).toBeNull();
        fireEvent.click(filter('All'));
        expect(rows()).toEqual(all);
        await store.search('noon');
        expect(store.get().searchHits.map(hit => hit.conversationId)).toEqual([DM]);
    });

    it('works with Slack alone', async () => {
        teams = false;
        await connect();
        render(<MessagesView chatId={DM} store={store} />);
        await waitFor(() => expect(rows()).toEqual([expect.stringContaining('Jo Park')]));
        expect(screen.queryByTestId('messages-filter')).toBeNull();
        expect(screen.queryByTestId('messages-not-ready')).toBeNull();
        const composer = await screen.findByTestId('messages-composer');
        fireEvent.change(composer, { target: { value: 'Noon works' } });
        fireEvent.keyDown(composer, { key: 'Enter' });
        await waitFor(() => expect(screen.getAllByTestId('messages-message').some(m => m.textContent?.includes('Noon works'))).toBe(true));
        expect(state.messages.some(m => m.conversationId === DM && m.text === 'Noon works')).toBe(true);
    });

    it('adds a post that arrives in the open channel', async () => {
        await connect();
        render(<MessagesView chatId={LAUNCH} store={store} />);
        expect(await screen.findByText('Launch is on Thursday.')).toBeInTheDocument();
        await waitFor(() => expect(store.get().accounts.slack.state).toBe(MessagingState.READY));
        await client.sendChannelMessage({ teamId: 'slack/T0MOCK', channelId: 'C0LAUNCH', text: 'Moved to Friday' });
        const added = state.channelMessages.at(-1)!;
        (state as unknown as { emit(event: WatchMessagesResponse['event']): void }).emit({ case: 'messageAdded', value: added });
        expect(await screen.findByText('Moved to Friday')).toBeInTheDocument();
    });
});

describe('SlackConnectionCard', () => {
    it('copies the app settings, connects with both tokens and disconnects', async () => {
        const writeText = vi.fn(async (_text: string) => undefined);
        vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
        const changed = vi.spyOn(store, 'accountChanged');
        render(<SlackConnectionCard />);
        fireEvent.click(await screen.findByRole('button', { name: 'Copy app settings' }));
        expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
        expect(writeText).toHaveBeenCalledWith(SLACK_APP_MANIFEST);
        vi.unstubAllGlobals();

        const button = screen.getByRole('button', { name: 'Connect' });
        fireEvent.change(screen.getByLabelText('User token'), { target: { value: ' xoxp-secret ' } });
        expect(button).toBeDisabled();
        fireEvent.change(screen.getByLabelText('App-level token'), { target: { value: 'xapp-secret' } });
        const update = vi.spyOn(client, 'updateMessagingConnection');
        fireEvent.click(button);
        expect(await screen.findByText('Acme')).toBeInTheDocument();
        expect(update).toHaveBeenCalledWith({ provider, config: { token: 'xoxp-secret', appToken: 'xapp-secret' } });
        expect(screen.queryByLabelText('User token')).toBeNull();
        expect(changed).toHaveBeenLastCalledWith(true);

        fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
        expect(await screen.findByLabelText('User token')).toHaveValue('');
        expect(changed).toHaveBeenLastCalledWith(false);
    });

    it('says why tokens are refused and keeps what was typed', async () => {
        render(<SlackConnectionCard />);
        fireEvent.change(await screen.findByLabelText('User token'), { target: { value: 'xoxp-old' } });
        fireEvent.change(screen.getByLabelText('App-level token'), { target: { value: 'xapp-old' } });
        vi.spyOn(client, 'updateMessagingConnection').mockRejectedValueOnce(new Error('Slack refused these tokens'));
        fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Slack refused these tokens');
        expect(screen.getByLabelText('User token')).toHaveValue('xoxp-old');
    });

    it('offers new tokens, or disconnecting, once Slack ends the sign-in', async () => {
        await connect();
        vi.spyOn(client, 'getMessagingConnection').mockResolvedValue({
            status: { status: 'signed-out', error: 'Slack no longer accepts this sign-in.', workspaceName: 'Acme', displayName: 'Jo' },
        } as never);
        render(<SlackConnectionCard />);
        expect(await screen.findByRole('alert')).toHaveTextContent('no longer accepts');
        expect(screen.getByLabelText('User token')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Disconnect' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Copy app settings' })).toBeNull();
    });
});

describe('Telegram', () => {
    const provider = MessagingProvider.TELEGRAM;
    const SAM = 'telegram/1000/u7';
    const signIn = async () => {
        await client.updateMessagingConnection({ provider, config: { apiId: '1', apiHash: 'x', phone: '+15550100' } });
        await client.updateMessagingConnection({ provider, config: { code: '12345' } });
    };

    it('joins Teams and Slack in the list, with a filter and without a channel section', async () => {
        await connect();
        render(<MessagesView chatId={null} store={store} />);
        await waitFor(() => expect(rows().some(row => row.includes('Jo Park'))).toBe(true));
        expect(screen.getAllByTestId('messages-filter').map(b => b.textContent)).toEqual(['All', 'Teams', 'Slack']);
        await signIn();
        await waitFor(() => expect(rows().some(row => row.includes('Sam Lee'))).toBe(true));
        fireEvent.click(filter('Telegram'));
        expect(rows()).toEqual([expect.stringContaining('Sam Lee')]);
        expect(screen.queryByTestId('messages-telegram')).toBeNull();
        // The filter's own network goes away: the rest shows again.
        await client.updateMessagingConnection({ provider, config: { enabled: false } });
        await waitFor(() => expect(rows().some(row => row.includes('Jo Park'))).toBe(true));
    });

    it('quotes the message it replies to, where Slack answers in its thread', async () => {
        await connect();
        await signIn();
        const send = vi.fn(async (_request: unknown) => ({ messageId: '1' }));
        (store as unknown as { client: { sendChatMessage: unknown } }).client.sendChatMessage = send;
        for (const [id, text] of [[SAM, 'Train is late.'], [DM, 'Lunch at noon?']]) {
            await store.open(id);
            const replyTo = store.get().messages.find(m => m.text === text)!;
            await store.send('ok', { replyTo });
        }
        expect(send.mock.calls.map(([request]) => request)).toMatchObject([
            { conversationId: SAM, threadRootId: '', quote: { messageId: '11', preview: 'Train is late.' } },
            { conversationId: DM, threadRootId: '1790000000.000100', quote: undefined },
        ]);
    });

    it('says why the account is not usable', async () => {
        await signIn();
        const read = client.getMessagingStatus;
        (store as unknown as { client: { getMessagingStatus: unknown } }).client.getMessagingStatus = async (request: { provider?: MessagingProvider }) => ({
            ...await read(request), ...(request.provider === provider ? { state: MessagingState.SIGNED_OUT, error: 'Connect again' } : {}),
        });
        render(<MessagesView chatId={null} store={store} />);
        expect(await screen.findByTestId('messages-telegram')).toHaveTextContent('Connect again');
    });

    it('asks for the phone number, then the code, then the password', async () => {
        render(<TelegramConnectionCard />);
        const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
        await screen.findByLabelText('API ID');
        type('API ID', '12345');
        type('API hash', 'abc');
        expect(screen.getByRole('button', { name: 'Send code' })).toBeDisabled();
        type('Phone number', '+1 555 0100');
        const update = vi.spyOn(client, 'updateMessagingConnection');
        fireEvent.click(screen.getByRole('button', { name: 'Send code' }));
        expect(await screen.findByLabelText('Sign-in code')).toHaveAccessibleDescription(/apps where you are signed in/);
        expect(update).toHaveBeenLastCalledWith({ provider, config: { apiId: '12345', apiHash: 'abc', phone: '+1 555 0100' } });

        fireEvent.click(screen.getByRole('button', { name: 'Start again' }));
        expect(await screen.findByLabelText('API ID')).toHaveValue('');
        type('API ID', '12345'); type('API hash', 'abc'); type('Phone number', '+15550100');
        fireEvent.click(screen.getByRole('button', { name: 'Send code' }));
        await screen.findByLabelText('Sign-in code');
        type('Sign-in code', '11111');
        update.mockResolvedValueOnce({
            status: { status: 'not-configured', error: null, workspaceName: null, displayName: null, question: { ask: 'password', hint: 'the usual' } },
        } as never);
        fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
        const password = await screen.findByLabelText('Two-step verification password');
        expect(password).toHaveAttribute('type', 'password');
        expect(password).toHaveAccessibleDescription('Your hint: the usual');
        type('Two-step verification password', 'secret');
        update.mockResolvedValueOnce({
            status: { status: 'ready', error: null, workspaceName: '', displayName: 'Mock User', question: null },
        } as never);
        fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
        expect(await screen.findByText('Mock User')).toBeInTheDocument();
        expect(update).toHaveBeenLastCalledWith({ provider, config: { password: 'secret' } });
        expect(screen.queryByLabelText('Two-step verification password')).toBeNull();
    });
});
