/**
 * The chat apps of a coc-server without a Node server (`COC_SERVER_WITHOUT_NODE`): the accounts of the
 * Messages view on messaging-sdk's mock Slack and Telegram, and the bridges as Admin sees them, which
 * stay off here; and that all of these are off when nobody asks for them. Nothing reaches a real network. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { createCocClient, createCocTransport, ChatService, ChatState, EventService, MessagingProvider, MessagingService, MessagingState, ProjectService, WatchRequestSchema } from '@plusplusoneplusplus/coc-api';
import { startMockSlackServer, startMockTelegramServer, type MockSlackServer, type MockTelegramServer } from '@plusplusoneplusplus/coc-native';
import { everythingInRust } from '../helpers/rust-switches';
import { safeRmSync } from '../helpers/safe-rm';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const { SLACK, TELEGRAM, TEAMS, WHATSAPP } = MessagingProvider;
const DM = 'slack/T0MOCK/D0ANA';

describe.skipIf(why !== undefined)(`Chat apps without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront | undefined;
    let slack: MockSlackServer;
    let telegram: MockTelegramServer;

    const start = async () => {
        front = await startWithoutNode(dir, 'ws-apps', {}, 'features:\n  teamsBridgeObservability: true\n', {
            COC_SECRET_STORE: 'file', COC_TEST_SLACK_API: slack.baseUrl, COC_TEST_TELEGRAM: telegram.address,
        });
    };
    const transport = () => createCocTransport({ baseUrl: front!.url });
    const client = () => createCocClient(MessagingService, transport());
    const connection = async (provider: MessagingProvider) => (await client().getMessagingConnection({ provider })).status;
    const until = (check: () => unknown) => vi.waitFor(check, { timeout: 20_000, interval: 50 });

    beforeEach(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-apps-')));
        slack = await startMockSlackServer();
        slack.addUser('U0ANA', 'Ana');
        slack.addDirectMessage('D0ANA', 'U0ANA');
        telegram = await startMockTelegramServer();
        telegram.revoke();
        await start();
    }, 90_000);
    afterEach(async () => {
        await front?.close();
        await Promise.all([slack.close(), telegram.close()]);
        safeRmSync(dir);
    });

    it('connects accounts, tells who watches of their messages, and connects them again after a restart', async () => {
        await client().updateMessagingConnection({ provider: SLACK, config: { token: slack.token, appToken: slack.appToken } });
        const update = (config: Record<string, string>) => client().updateMessagingConnection({ provider: TELEGRAM, config });
        await update({ apiId: String(telegram.apiId), apiHash: telegram.apiHash, phone: telegram.phone });
        await update({ code: telegram.code });
        expect(await connection(TELEGRAM)).toMatchObject({ status: 'ready', displayName: 'Mock Me' });

        // Unlike `close`, this leaves the data.
        await front!.kill();
        await start();
        for (const provider of [SLACK, TELEGRAM]) {await until(async () => expect(await connection(provider)).toMatchObject({ status: 'ready' }));}
        await slack.connected(1);
        const texts: string[] = [];
        let watching = false;
        const request = create(WatchRequestSchema, { subscriptions: [{ id: 'messages', target: { case: 'messages', value: {} } }] });
        void (async () => {
            for await (const { event } of createCocClient(EventService, transport()).watch(request)) {
                if (event.case !== 'messaging') {continue;}
                watching = true;
                if (event.value.event.case === 'messageAdded') {texts.push(event.value.event.value.text);}
            }
        })().catch(() => undefined);
        await until(() => expect(watching).toBe(true));
        slack.postAs('U0ANA', 'D0ANA', 'ping');
        await until(() => expect(texts).toEqual(['ping']));
        await client().sendChatMessage({ conversationId: DM, text: 'pong' });
        expect(slack.messages('D0ANA').at(-1)?.text).toBe('pong');
        expect(front!.log()).not.toMatch(/missing without Node: the (event|query) (messaging|teams|whatsapp|account)/);
    }, 120_000);

    it('answers Admin about WhatsApp and the Teams channel', async () => {
        expect((await client().getMessagingStatus({ provider: SLACK })).state).toBe(MessagingState.NOT_CONFIGURED);
        expect(await connection(WHATSAPP)).toMatchObject({ enabled: false, status: 'disconnected' });
        const teams = await client().getMessagingConnection({ provider: TEAMS });
        expect(teams.status).toMatchObject({ enabled: false, status: 'disconnected', oauthAvailable: true, teamsOAuthAvailable: true, teamsBridgeObservabilityEnabled: true });
        expect([teams.ic3OwnCommands, teams.reactions]).toEqual([expect.any(Object), expect.any(Object)]);
        expect((await client().updateMessagingConnection({ provider: TEAMS, config: { ic3Region: 'emea' } })).status).toMatchObject({ ic3Region: 'emea' });
        await expect(client().updateMessagingConnection({ provider: TEAMS, reconnect: true })).rejects.toThrow('Teams integration is disabled');
        await expect(client().startMessagingSignIn({ provider: TEAMS })).rejects.toThrow('Configure the Teams messaging tenant ID and sign in');
        expect((await client().listMessagingConnectionAttempts({ provider: TEAMS })).attempts).toMatchObject([{ result: 'failed', failureCategory: 'configuration' }]);
        expect(front!.log()).not.toMatch(/missing without Node: the (event|query) (messaging|teams|whatsapp|account)/);
    }, 60_000);

    it('has everything but the chat apps when nobody sets a switch', async () => {
        await front!.close();
        fs.rmSync(path.join(dir, 'data'), { recursive: true, force: true });
        front = await startWithoutNode(dir, 'ws-apps', {}, '', Object.fromEntries(Object.keys(everythingInRust()).map(name => [name, ''])));
        const off = /messages in Slack, Telegram, Teams and WhatsApp aren't available yet on a CoC server without Node/;
        await expect(client().listConversations({})).rejects.toThrow(off);
        // The page's other subscriptions on the same stream go on.
        const request = create(WatchRequestSchema, { subscriptions: [
            { id: 'messages', target: { case: 'messages', value: {} } }, { id: 'changes', target: { case: 'changes', value: { topics: ['repos'] } } },
        ] });
        const heard = new Map<string, unknown>();
        const stop = new AbortController();
        const watched = (async () => {
            for await (const { subscriptionId, event } of createCocClient(EventService, transport()).watch(request, { signal: stop.signal })) {heard.set(`${subscriptionId} ${event.case}`, event.value);}
        })().catch((error: unknown) => { if (!stop.signal.aborted) {throw error;} });
        await until(() => expect([...heard.keys()].sort()).toEqual([' heartbeat', 'changes synced', 'messages ended']));
        expect(heard.get('messages ended')).toMatchObject({ code: 'unimplemented', message: expect.stringMatching(off) });
        fs.mkdirSync(path.join(dir, 'other'), { recursive: true });
        await createCocClient(ProjectService, transport()).createRepo({ rootPath: path.join(dir, 'other') });
        await until(() => expect(heard.has('changes changed')).toBe(true));
        stop.abort();
        await watched;
        await until(() => expect(front!.log()).toMatch(off));
        const chats = createCocClient(ChatService, transport());
        const { chat } = await chats.createChat({ repoId: 'ws-apps', text: 'Hello', model: { provider: 'copilot' } });
        await until(async () => expect((await chats.getChat({ id: chat!.id })).chat?.state).toBe(ChatState.IDLE));
        expect(front!.log().match(/missing without Node: .*/g)?.sort()).toEqual(['missing without Node: coc.v1.MessagingService/ListConversations', 'missing without Node: some kind of request to coc.v1.EventService/Watch']);
    }, 60_000);
});
