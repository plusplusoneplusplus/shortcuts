/**
 * The connected Slack and Telegram accounts over MessagingService, on the real
 * SDK sessions and their in-memory networks. The same suite runs for the
 * accounts of this process and for those `coc-server` owns.
 */
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { create } from '@bufbuild/protobuf';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import {
    channelConversationId, ConversationKind, createCocClient, createCocTransport, createEventService, EventService, GroupAlerts, MessagingProvider, MessagingService,
    MessagingState, WatchRequestSchema, type WatchMessagesResponse,
} from '@plusplusoneplusplus/coc-api';
import { startMockSlackServer, startMockTelegramServer, type MockSlackServer, type MockTelegramServer } from '@plusplusoneplusplus/coc-native';
import { TeamsChatsRuntime } from '../../src/server/messaging/teams-chats-runtime';
import { withAccountEvents, type AccountChats } from '../../src/server/rpc/messaging-accounts';
import type { MessagingConnectionOps } from '../../src/server/rpc/messaging-connections';
import { createMessagingWatchHandler, registerMessagingService } from '../../src/server/rpc/messaging-service';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { safeRmSync } from './safe-rm';

const provider = MessagingProvider.SLACK;
const TEAM = 'slack/T0MOCK';
const DM = `${TEAM}/D0ANA`;
const LAUNCH = channelConversationId(TEAM, 'C0LAUNCH');
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

/** Where the accounts are kept, and the mock networks they reach. */
export interface Networks { slackApiUrl?: string; telegramMockAddress?: string }

/** The accounts of one server. */
export interface AccountsUnderTest {
    accounts: AccountChats[];
    connections: MessagingConnectionOps;
    /** A server that answers EventService itself; the test's own server does otherwise. */
    eventsUrl?: string;
    close(): void | Promise<void>;
}

/** `open` starts the accounts on what `dataDir` holds. */
export function accountChatsSuite(open: (options: Networks & { dataDir: string }) => AccountsUnderTest | Promise<AccountsUnderTest>): void {
    let dataDir: string;
    let teams: TeamsChatsRuntime;
    let accounts: AccountsUnderTest;
    let server: http.Server;
    let baseUrl: string;

    async function serve(networks: Networks) {
        teams = new TeamsChatsRuntime({ dataDir, openStore: null, teams: { getIc3Region: () => null, onIc3RegionChange: () => () => {} } });
        accounts = await open({ dataDir, ...networks });
        const handleRpc = createRpcHandler(router => {
            registerMessagingService(router, teams, accounts.connections, { accounts: accounts.accounts });
            router.service(EventService, createEventService({ watchMessages: accounts.accounts.reduce(withAccountEvents, createMessagingWatchHandler(teams)) }));
        });
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    async function stop() {
        await accounts.close();
        teams.dispose();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }

    beforeEach(() => {
        vi.stubEnv('COC_SECRET_STORE', 'file');
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-accounts-'));
    });

    afterEach(async () => {
        await stop();
        safeRmSync(dataDir);
        vi.unstubAllEnvs();
    });

    const client = () => createCocClient(MessagingService, createCocTransport({ baseUrl }));
    const secretsFile = () => path.join(dataDir, 'messaging-secrets.json');
    const secrets = () => fs.existsSync(secretsFile()) ? fs.readFileSync(secretsFile(), 'utf8') : '';
    const until = (check: () => unknown) => vi.waitFor(check, { timeout: 10_000, interval: 20 });

    /** Live messages events as they arrive, until the test ends. */
    async function watch(): Promise<WatchMessagesResponse[]> {
        const seen: WatchMessagesResponse[] = [];
        const request = create(WatchRequestSchema, { subscriptions: [{ id: 'messages', target: { case: 'messages', value: {} } }] });
        void (async () => {
            for await (const { event } of createCocClient(EventService, createCocTransport({ baseUrl: accounts.eventsUrl ?? baseUrl })).watch(request)) {
                if (event.case === 'messaging') {seen.push(event.value);}
            }
        })().catch(() => undefined);
        await vi.waitFor(() => expect(seen.some(e => e.event.case === 'networkStatusChanged')).toBe(true));
        return seen;
    }

    describe('Connect RPC: MessagingService for Slack', () => {
        let slackServer: MockSlackServer;
        const start = (slackUrl = slackServer.baseUrl) => serve({ slackApiUrl: slackUrl });

        beforeEach(async () => {
            slackServer = await startMockSlackServer();
            slackServer.addUser('U0ANA', 'Ana');
            slackServer.addDirectMessage('D0ANA', 'U0ANA');
            slackServer.addChannel('C0LAUNCH', 'launch', ['U0ANA']);
        });
        afterEach(() => slackServer.close());

        const connect = (config = { token: slackServer.token, appToken: slackServer.appToken }) => client().updateMessagingConnection({ provider, config });

        it('does nothing and stores nothing until an account is connected', async () => {
            await start();
            const status = await client().getMessagingStatus({ provider });
            expect(status).toMatchObject({ state: MessagingState.NOT_CONFIGURED, error: '' });
            expect(status.account).toBeUndefined();
            expect(await client().listTeams({ provider })).toMatchObject({ state: MessagingState.NOT_CONFIGURED, teams: [] });
            await expect(client().listConversations({ provider })).rejects.toMatchObject({ code: Code.FailedPrecondition });
            expect((await client().getMessagingConnection({ provider })).status).toEqual({ status: 'not-configured', workspaceName: null, displayName: null, error: null, question: null });
            expect(fs.readdirSync(dataDir)).toEqual([]);
        });

        it('connects with both tokens, keeps them off every answer, and disconnects without a trace', async () => {
            await start();
            slackServer.postAs('U0ANA', 'D0ANA', 'hello');
            const answer = await connect();
            expect(answer.status).toEqual({ status: 'ready', workspaceName: 'Mock workspace', displayName: 'coc', error: null, question: null });
            const status = await client().getMessagingStatus({ provider });
            expect(status.account).toMatchObject({ provider, userId: 'U0ME', displayName: 'coc', workspaceName: 'Mock workspace' });
            await until(async () => expect((await client().listConversations({ provider })).conversations).toHaveLength(1));
            expect(secrets()).toContain(slackServer.token);
            if (process.platform !== 'win32') {expect(fs.statSync(secretsFile()).mode & 0o777).toBe(0o600);}

            expect((await client().updateMessagingConnection({ provider, config: { enabled: false } })).status).toMatchObject({ status: 'not-configured', workspaceName: null });
            expect(secrets()).not.toContain(slackServer.token);
            expect(fs.existsSync(path.join(dataDir, 'messaging', 'slack-store'))).toBe(false);
            await expect(client().listConversations({ provider })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        });

        it('refuses wrong tokens and saves none of them', async () => {
            await start();
            await expect(connect({ token: 'xoxb-bot', appToken: slackServer.appToken })).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: 'The user token starts with xoxp-' });
            await expect(connect({ token: slackServer.token, appToken: 'xoxp-1' })).rejects.toMatchObject({ rawMessage: 'The app-level token starts with xapp-' });
            await expect(connect({ token: 'xoxp-wrong', appToken: slackServer.appToken })).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: expect.stringContaining('refused') });
            await expect(connect({ token: slackServer.token, appToken: 'xapp-wrong' })).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: expect.stringContaining('refused') });
            await expect(client().updateMessagingConnection({ provider, config: { token: slackServer.token } })).rejects.toMatchObject({ code: Code.InvalidArgument });
            expect((await client().getMessagingStatus({ provider })).state).toBe(MessagingState.NOT_CONFIGURED);
            expect(fs.existsSync(secretsFile())).toBe(false);
        });

        it('comes back after a restart, also when Slack is away at first', async () => {
            await start();
            await connect();
            await stop();
            await start('http://127.0.0.1:9');
            await until(async () => expect((await client().getMessagingStatus({ provider })).error).toBe('Could not reach Slack'));
            expect(await client().getMessagingStatus({ provider })).toMatchObject({ state: MessagingState.CONNECTING, account: { workspaceName: 'Mock workspace' } });
            await stop();
            await start();
            await until(async () => expect((await client().getMessagingStatus({ provider })).state).toBe(MessagingState.READY));
            expect((await client().listTeams({ provider })).teams).toMatchObject([{ id: TEAM, name: 'Mock workspace', channels: [{ id: 'C0LAUNCH', teamId: TEAM, name: 'launch' }] }]);
        });

        it('reports a revoked sign-in and takes new tokens', async () => {
            await start();
            await connect();
            const seen = await watch();
            slackServer.revoke();
            await client().listChannelPosts({ teamId: TEAM, channelId: 'C0LAUNCH' }).catch(() => undefined);
            await until(() => expect(seen.at(-1)?.event).toMatchObject({ case: 'networkStatusChanged', value: { provider, state: MessagingState.SIGNED_OUT } }));
            expect((await client().getMessagingStatus({ provider })).error).toContain('Connect again');
            await expect(client().sendChatMessage({ conversationId: DM, text: 'x' })).rejects.toMatchObject({ code: Code.Unauthenticated });
        });

        it('lists, reads, sends, replies, edits, likes and deletes in a chat', async () => {
            await start();
            const hello = slackServer.postAs('U0ANA', 'D0ANA', 'hello');
            await connect();
            await until(async () => expect((await client().listConversations({ provider })).conversations).toMatchObject([
                { id: DM, kind: ConversationKind.DIRECT, title: 'Ana', unread: true, lastMessage: { conversationId: DM, text: 'hello', senderName: 'Ana', fromMe: false } },
            ]));
            const { messageId } = await client().sendChatMessage({
                conversationId: DM, text: 'Hi @Ana', mentions: [{ userId: 'U0ANA', displayName: 'Ana' }], threadRootId: hello,
                images: [{ data: PNG, filename: 'a.png', mimeType: 'image/png' }],
            });
            const { messages } = await client().listChatMessages({ conversationId: DM });
            const reply = messages.find(m => m.id === messageId)!;
            expect(reply).toMatchObject({ fromMe: true, replyToId: hello, threadRootId: hello, attachments: [{ kind: 'image' }] });
            const image = await client().getChatImage({ conversationId: DM, attachmentId: reply.attachments[0].id });
            expect([Buffer.from(image.data), image.mimeType]).toEqual([Buffer.from(PNG), 'image/png']);

            await client().editChatMessage({ conversationId: DM, messageId, text: 'Hello Ana' });
            await client().setReaction({ conversationId: DM, messageId: hello, reaction: 'like' });
            await client().updateConversation({ conversationId: DM, readMessageId: messageId, updateMask: { paths: ['read_message_id'] } });
            const at = (ts: string) => slackServer.messages('D0ANA').find(m => m.ts === ts);
            expect(at(messageId)).toMatchObject({ text: 'Hello Ana', threadTs: hello });
            expect(at(hello)?.reactions).toEqual(['+1']);
            expect(slackServer.readUpTo('D0ANA')).toBe(messageId);
            await client().deleteChatMessage({ conversationId: DM, messageId });
            expect(at(messageId)).toBeUndefined();

            await until(async () => expect((await client().searchMessages({ provider, query: 'HELLO' })).hits).toMatchObject([{ conversationId: DM, messageId: hello }]));
            await expect(client().listChatMessages({ conversationId: 'slack/T0OTHER/D0ANA' })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(client().sendChatMessage({ conversationId: DM, text: ' ' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        });

        it('reads and writes channel posts and their replies', async () => {
            await start();
            await connect();
            const post = slackServer.postAs('U0ANA', 'C0LAUNCH', 'Ship it?');
            const reply = slackServer.postAs('U0ANA', 'C0LAUNCH', 'Today', post);
            const target = { teamId: TEAM, channelId: 'C0LAUNCH' };
            expect((await client().listChannelPosts(target)).posts).toMatchObject([{ message: { id: post, conversationId: LAUNCH, text: 'Ship it?' }, replyCount: 1 }]);
            const { messageId } = await client().sendChannelMessage({ ...target, text: 'Yes', replyToId: post });
            expect((await client().listPostReplies({ ...target, postId: post })).replies.map(m => [m.id, m.threadRootId, m.fromMe])).toEqual([[reply, post, false], [messageId, post, true]]);
            // The chat methods take a channel's id too, for mentions, images and edits.
            const sent = await client().sendChatMessage({ conversationId: LAUNCH, text: 'New post' });
            await client().editChatMessage({ conversationId: LAUNCH, messageId: sent.messageId, text: 'Newer post' });
            expect(slackServer.messages('C0LAUNCH').at(-1)?.text).toBe('Newer post');
            await expect(client().listChannelPosts({ teamId: 'slack/T0OTHER', channelId: 'C0LAUNCH' })).rejects.toMatchObject({ code: Code.NotFound });
        });

        it('streams live messages, and notifies for chats and mentions but not for other channel posts', async () => {
            await start();
            await connect();
            await slackServer.connected(1);
            const seen = await watch();
            const notified = () => seen.flatMap(e => e.event.case === 'notify' ? [[e.event.value.conversationId, e.event.value.preview]] : []);
            slackServer.postAs('U0ANA', 'C0LAUNCH', 'just a post');
            slackServer.postAs('U0ANA', 'D0ANA', 'ping');
            slackServer.postAs('U0ANA', 'C0LAUNCH', 'look <@U0ME>');
            await until(() => expect(notified()).toHaveLength(2));
            expect(notified()).toEqual([[DM, 'ping'], [LAUNCH, 'look @CoC']]);
            expect(seen.at(-1)?.totalUnread).toBe(2);
            expect(seen.flatMap(e => e.event.case === 'messageAdded' ? [[e.event.value.conversationId, e.event.value.text]] : []))
                .toEqual([[LAUNCH, 'just a post'], [DM, 'ping'], [LAUNCH, 'look @CoC']]);

            await client().updateConversation({ conversationId: DM, viewed: true, updateMask: { paths: ['viewed'] } });
            await until(() => expect(seen.at(-1)).toMatchObject({ event: { case: 'cleared', value: { conversationId: DM } }, totalUnread: 1 }));

            await client().updateConversation({ conversationId: DM, muted: true, updateMask: { paths: ['muted'] } });
            slackServer.postAs('U0ANA', 'D0ANA', 'quiet');
            await until(() => expect(seen.at(-1)?.event).toMatchObject({ case: 'messageAdded', value: { text: 'quiet' } }));
            expect(notified()).toHaveLength(2);
        });

        it('keeps one notification policy for both networks', async () => {
            await start();
            const answer = await client().updateConversation({ notifyPolicy: { groups: GroupAlerts.OFF, doNotDisturb: true }, updateMask: { paths: ['notify_policy'] } });
            expect(answer.notifyPolicy).toMatchObject({ groups: GroupAlerts.OFF, doNotDisturb: true });
            for (const of of [MessagingProvider.UNSPECIFIED, provider]) {
                expect((await client().getMessagingStatus({ provider: of })).notifyPolicy).toMatchObject({ groups: GroupAlerts.OFF, doNotDisturb: true });
            }
        });
    });

    describe('Connect RPC: MessagingService for Telegram', () => {
        const provider = MessagingProvider.TELEGRAM;
        const SAM = 'telegram/1000/u7';
        const PLANS = 'telegram/1000/g8';
        let telegram: MockTelegramServer;

        beforeEach(async () => {
            telegram = await startMockTelegramServer();
            telegram.revoke();
            telegram.addUser(7, 'Sam Lee');
            telegram.addGroup('g8', 'Plans', [7]);
            await serve({ slackApiUrl: 'http://127.0.0.1:9', telegramMockAddress: telegram.address });
        });
        afterEach(() => telegram.close());

        const update = async (config: Record<string, string | boolean>) => (await client().updateMessagingConnection({ provider, config })).status;
        const phone = () => ({ apiId: String(telegram.apiId), apiHash: telegram.apiHash, phone: telegram.phone });
        const connect = async () => {
            await update(phone());
            return update({ code: telegram.code });
        };

        it('signs in step by step, keeps the session off every answer, and signs out', async () => {
            telegram.setPassword('correct horse');
            telegram.postAs(7, 'u7', 'hello');
            await expect(update({ ...phone(), apiId: 'x' })).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: 'The API ID is a number' });
            await expect(update({ ...phone(), phone: '0155' })).rejects.toMatchObject({ rawMessage: expect.stringContaining('country code') });
            await expect(update({ ...phone(), phone: '+1' })).rejects.toMatchObject({ rawMessage: 'Telegram does not know this phone number' });
            await expect(update({ ...phone(), apiHash: 'x' })).rejects.toMatchObject({ rawMessage: expect.stringContaining('API hash') });
            await expect(update({ code: '1' })).rejects.toMatchObject({ code: Code.InvalidArgument });
            telegram.refuseNext('auth.sendCode', 420, 'FLOOD_WAIT_90');
            await expect(update(phone())).rejects.toMatchObject({ code: Code.ResourceExhausted, rawMessage: expect.stringContaining('2 minutes') });

            expect(await update({ ...phone(), phone: '+1 555-0100' })).toMatchObject({ status: 'not-configured', question: { ask: 'code', sentTo: 'app' } });
            expect(await update({ cancel: true })).toMatchObject({ question: null });
            await update(phone());
            await expect(update({ code: '1' })).rejects.toMatchObject({ rawMessage: 'This code is not right' });
            expect(await update({ code: telegram.code })).toMatchObject({ status: 'not-configured', question: { ask: 'password', hint: 'the usual' } });
            await expect(update({ password: 'wrong' })).rejects.toMatchObject({ rawMessage: 'This password is not right' });
            expect((await client().getMessagingConnection({ provider })).status).toMatchObject({ question: { ask: 'password' } });
            expect(secrets()).toBe('');
            expect(await update({ password: 'correct horse' })).toEqual({ status: 'ready', workspaceName: '', displayName: 'Mock Me', error: null, question: null });
            expect(secrets()).toContain('telegram');
            for (const secret of ['correct horse', telegram.apiHash, telegram.phone]) {expect(secrets()).not.toContain(secret);}
            expect(await client().getMessagingStatus({ provider })).toMatchObject({ state: MessagingState.READY, account: { provider, userId: '1000', displayName: 'Mock Me' } });
            expect(await client().listTeams({ provider })).toMatchObject({ state: MessagingState.READY, teams: [] });
            expect((await client().getMessagingStatus({ provider: MessagingProvider.SLACK })).state).toBe(MessagingState.NOT_CONFIGURED);

            expect(await update({ enabled: false })).toMatchObject({ status: 'not-configured', displayName: null });
            expect(telegram.signedIn).toBe(false);
            expect(fs.readdirSync(path.join(dataDir, 'messaging')).filter(name => name.includes('store'))).toEqual([]);
        });

        it('comes back after a restart, and takes a new sign-in once the old one was ended elsewhere', async () => {
            await connect();
            await stop();
            await serve({ telegramMockAddress: telegram.address });
            await until(async () => expect((await client().getMessagingStatus({ provider })).state).toBe(MessagingState.READY));
            const seen = await watch();
            telegram.revoke();
            await expect(client().sendChatMessage({ conversationId: SAM, text: 'x' })).rejects.toMatchObject({ code: Code.Unauthenticated });
            await until(() => expect(seen.at(-1)?.event).toMatchObject({ case: 'networkStatusChanged', value: { provider, state: MessagingState.SIGNED_OUT } }));
            expect((await client().getMessagingStatus({ provider })).error).toBe('Telegram no longer accepts this sign-in. Connect again in Admin > Telegram.');
            expect(await connect()).toMatchObject({ status: 'ready', error: null });
        });

        it('disconnects although Telegram refuses, and says that the sign-in is still listed there', async () => {
            await connect();
            telegram.refuseNext('auth.logOut', 400, 'MOCK_REFUSED');
            await expect(update({ enabled: false })).rejects.toMatchObject({ code: Code.Unavailable, rawMessage: expect.stringContaining('list of devices') });
            expect((await client().getMessagingStatus({ provider })).state).toBe(MessagingState.NOT_CONFIGURED);
            expect(secrets()).not.toContain('telegram');
        });

        it('lists, reads, quotes, edits, likes, types and deletes', async () => {
            const hello = telegram.postAs(7, 'u7', 'hello');
            await connect();
            await until(async () => expect((await client().listConversations({ provider })).conversations).toMatchObject([
                { id: SAM, kind: ConversationKind.DIRECT, title: 'Sam Lee', unread: true, lastMessage: { conversationId: SAM, text: 'hello', senderName: 'Sam Lee', fromMe: false } },
            ]));
            const { messageId } = await client().sendChatMessage({
                conversationId: SAM, text: 'hi', quote: { messageId: String(hello), senderId: '7', senderName: 'Sam Lee', preview: 'hello' },
                images: [{ data: PNG, filename: 'a.png', mimeType: 'image/png' }],
            });
            const reply = (await client().listChatMessages({ conversationId: SAM })).messages.find(m => m.id === messageId)!;
            expect(reply).toMatchObject({ fromMe: true, replyToId: String(hello), threadRootId: '', attachments: [{ kind: 'image' }] });
            const image = await client().getChatImage({ conversationId: SAM, attachmentId: reply.attachments[0].id });
            expect([Buffer.from(image.data), image.mimeType]).toEqual([Buffer.from(PNG), 'image/png']);

            await client().editChatMessage({ conversationId: SAM, messageId, text: 'hi Sam' });
            await client().setReaction({ conversationId: SAM, messageId: String(hello), reaction: 'like' });
            await client().updateConversation({ conversationId: SAM, readMessageId: String(hello), updateMask: { paths: ['read_message_id'] } });
            await client().sendTyping({ conversationId: SAM });
            expect(telegram.messages('u7')).toMatchObject([{ id: hello, reactions: ['👍'] }, { text: 'hi Sam', replyTo: hello, hasFile: true }]);
            expect([telegram.readUpTo('u7'), telegram.typingCount('u7')]).toEqual([hello, 1]);
            await client().deleteChatMessage({ conversationId: SAM, messageId });
            expect(telegram.messages('u7')).toHaveLength(1);
            await until(async () => expect((await client().searchMessages({ provider, query: 'HELLO' })).hits).toMatchObject([{ conversationId: SAM }]));
            await expect(client().listChatMessages({ conversationId: 'telegram/2/u7' })).rejects.toMatchObject({ code: Code.NotFound });
        });

        it('streams typing and messages, and keeps the mutes of Telegram unless CoC says otherwise', async () => {
            telegram.postAs(7, 'u7', 'old');
            telegram.arrange('u7', false, false, true);
            await connect();
            await telegram.connected(1);
            const seen = await watch();
            const events = () => seen.map(e => e.event);
            const notified = () => events().flatMap(e => e.case === 'notify' ? [e.value.preview] : []);
            const mutedInList = async () => (await client().listConversations({ provider })).conversations.find(c => c.id === SAM)?.muted;
            await until(async () => expect(await mutedInList()).toBe(true));
            telegram.typeAs(7, 'g8');
            await until(() => expect(events()).toContainEqual(expect.objectContaining({ case: 'typing', value: expect.objectContaining({ conversationId: PLANS, userId: '7' }) })));
            telegram.postAs(7, 'u7', 'quiet');
            await until(() => expect(events().at(-1)).toMatchObject({ case: 'messageAdded', value: { conversationId: SAM, text: 'quiet' } }));

            const unmute = (muted: boolean) => client().updateConversation({ conversationId: SAM, muted, updateMask: { paths: ['muted'] } });
            await unmute(false);
            expect(await mutedInList()).toBe(false);
            telegram.postAs(7, 'u7', 'loud');
            await until(() => expect(notified()).toEqual(['loud']));
            await stop();
            await serve({ telegramMockAddress: telegram.address });
            await until(async () => expect(await mutedInList()).toBe(false));
            await unmute(true);
            expect(await mutedInList()).toBe(true);
        });
    });
}
