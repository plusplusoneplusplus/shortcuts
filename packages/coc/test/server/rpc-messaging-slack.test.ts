/** The connected Slack account over MessagingService, on the real SDK session and its in-memory Slack workspace. */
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
import { startMockSlackServer, type MockSlackServer } from '@plusplusoneplusplus/coc-native';
import { SlackChatsRuntime } from '../../src/server/messaging/slack-chats-runtime';
import { TeamsChatsRuntime } from '../../src/server/messaging/teams-chats-runtime';

import { createMessagingWatchHandler, registerMessagingService } from '../../src/server/rpc/messaging-service';
import { withSlackEvents } from '../../src/server/rpc/messaging-slack';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { safeRmSync } from '../helpers/safe-rm';

const provider = MessagingProvider.SLACK;
const TEAM = 'slack/T0MOCK';
const DM = `${TEAM}/D0ANA`;
const LAUNCH = channelConversationId(TEAM, 'C0LAUNCH');
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe('Connect RPC: MessagingService for Slack', () => {
    let dataDir: string;
    let slackServer: MockSlackServer;
    let teams: TeamsChatsRuntime;
    let slack: SlackChatsRuntime;
    let server: http.Server;
    let baseUrl: string;

    async function start(slackUrl = slackServer.baseUrl) {
        teams = new TeamsChatsRuntime({ dataDir, openStore: null, teams: { getIc3Region: () => null, onIc3RegionChange: () => () => {} } });
        slack = new SlackChatsRuntime({ dataDir, baseUrl: slackUrl, retryDelayMs: 20 });
        const handleRpc = createRpcHandler(router => {
            registerMessagingService(router, teams, { slack }, { slack });
            router.service(EventService, createEventService({ watchMessages: withSlackEvents(createMessagingWatchHandler(teams), slack) }));
        });
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    async function stop() {
        slack.dispose();
        teams.dispose();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }

    beforeEach(async () => {
        vi.stubEnv('COC_SECRET_STORE', 'file');
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-slack-'));
        slackServer = await startMockSlackServer();
        slackServer.addUser('U0ANA', 'Ana');
        slackServer.addDirectMessage('D0ANA', 'U0ANA');
        slackServer.addChannel('C0LAUNCH', 'launch', ['U0ANA']);
    });

    afterEach(async () => {
        await stop();
        slackServer.close();
        safeRmSync(dataDir);
        vi.unstubAllEnvs();
    });

    const client = () => createCocClient(MessagingService, createCocTransport({ baseUrl }));
    const connect = (config = { token: slackServer.token, appToken: slackServer.appToken }) => client().updateMessagingConnection({ provider, config });
    const secretsFile = () => path.join(dataDir, 'messaging-secrets.json');

    /** Live messages events as they arrive, until the test ends. */
    async function watch(): Promise<WatchMessagesResponse[]> {
        const seen: WatchMessagesResponse[] = [];
        const request = create(WatchRequestSchema, { subscriptions: [{ id: 'messages', target: { case: 'messages', value: {} } }] });
        void (async () => {
            for await (const { event } of createCocClient(EventService, createCocTransport({ baseUrl })).watch(request)) {
                if (event.case === 'messaging') {seen.push(event.value);}
            }
        })().catch(() => undefined);
        await vi.waitFor(() => expect(seen.some(e => e.event.case === 'networkStatusChanged')).toBe(true));
        return seen;
    }
    const until = (check: () => unknown) => vi.waitFor(check, { timeout: 10_000, interval: 20 });

    it('does nothing and stores nothing until an account is connected', async () => {
        await start();
        const status = await client().getMessagingStatus({ provider });
        expect(status).toMatchObject({ state: MessagingState.NOT_CONFIGURED, error: '' });
        expect(status.account).toBeUndefined();
        expect(await client().listTeams({ provider })).toMatchObject({ state: MessagingState.NOT_CONFIGURED, teams: [] });
        await expect(client().listConversations({ provider })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        expect((await client().getMessagingConnection({ provider })).status).toEqual({ status: 'not-configured', workspaceName: null, displayName: null, error: null });
        expect(fs.readdirSync(dataDir)).toEqual([]);
    });

    it('connects with both tokens, keeps them off every answer, and disconnects without a trace', async () => {
        await start();
        slackServer.postAs('U0ANA', 'D0ANA', 'hello');
        const answer = await connect();
        expect(answer.status).toEqual({ status: 'ready', workspaceName: 'Mock workspace', displayName: 'coc', error: null });
        const status = await client().getMessagingStatus({ provider });
        expect(status.account).toMatchObject({ provider, userId: 'U0ME', displayName: 'coc', workspaceName: 'Mock workspace' });
        await until(async () => expect((await client().listConversations({ provider })).conversations).toHaveLength(1));
        expect(fs.readFileSync(secretsFile(), 'utf8')).toContain(slackServer.token);
        if (process.platform !== 'win32') {expect(fs.statSync(secretsFile()).mode & 0o777).toBe(0o600);}

        expect((await client().updateMessagingConnection({ provider, config: { enabled: false } })).status).toMatchObject({ status: 'not-configured', workspaceName: null });
        expect(fs.existsSync(secretsFile()) && fs.readFileSync(secretsFile(), 'utf8').includes(slackServer.token)).toBe(false);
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
        await until(() => expect(slack.status.error).toBe('Could not reach Slack'));
        expect(await client().getMessagingStatus({ provider })).toMatchObject({ state: MessagingState.CONNECTING, account: { workspaceName: 'Mock workspace' } });
        await stop();
        await start();
        await until(() => expect(slack.status.state).toBe('ready'));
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
