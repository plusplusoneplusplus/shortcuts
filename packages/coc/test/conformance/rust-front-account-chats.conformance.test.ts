/**
 * The Slack and Telegram accounts owned by coc-server
 * (COC_STORE_OWNER_ACCOUNT_CHATS=server) must do what Node's do: the suite of
 * the Node accounts runs against a coc-server, live events included: those that
 * go through Node, and those of a stream that coc-server makes itself
 * (COC_SERVICE_OWNER_EVENT_SERVICE=server, with the Teams chats there too).
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { Code } from '@connectrpc/connect';
import { createCocClient, createCocTransport, GroupAlerts, MessagingProvider, MessagingService, MessagingState } from '@plusplusoneplusplus/coc-api';
import { describe, expect, it } from 'vitest';
import { accountChatsFrontRegistration, FrontAccountChats } from '../../src/server/messaging/front-account-chats';
import { accountChatsSuite } from '../helpers/account-chats-suite';
import { rustFrontUnavailable, startFrontBesideStandIn, startRustFront } from './targets';

const why = rustFrontUnavailable();

describe.skipIf(why !== undefined)(`Rust front Slack and Telegram accounts${why ? ` [skipped: ${why}]` : ''}`, () => {
    describe.each([
        ['Node', {}],
        ['coc-server', { COC_STORE_OWNER_TEAMS_CHATS: 'server', COC_SERVICE_OWNER_EVENT_SERVICE: 'server' }],
    ])('with streams made by %s', (streams, owners) => accountChatsSuite(async options => {
        const front = await startFrontBesideStandIn({ COC_STORE_OWNER_ACCOUNT_CHATS: 'server', ...owners });
        const accountChats = new FrontAccountChats({ ...options, channel: front.channel });
        await front.serveEvents([accountChatsFrontRegistration({ accountChats })]);
        return {
            accounts: [accountChats], connections: { frontAccounts: accountChats },
            eventsUrl: streams === 'coc-server' ? front.url : undefined,
            close: async () => {
                accountChats.dispose();
                await front.close();
            },
        };
    }));

    it('answers a client itself when it has MessagingService too', async () => {
        const owners = { COC_SERVICE_OWNER_MESSAGING_SERVICE: 'server', COC_STORE_OWNER_TEAMS_CHATS: 'server', COC_STORE_OWNER_ACCOUNT_CHATS: 'server' };
        const front = await startRustFront('127.0.0.1', { ...owners, COC_SECRET_STORE: 'file' });
        try {
            const client = createCocClient(MessagingService, createCocTransport({ baseUrl: front.url }));
            const update = { updateMask: { paths: ['notify_policy'] }, notifyPolicy: { groups: GroupAlerts.OFF, doNotDisturb: true } };
            expect(await client.updateConversation(update)).toMatchObject({ notifyPolicy: update.notifyPolicy });
            for (const [provider, config, refusal] of [
                [MessagingProvider.SLACK, { token: 'xoxb-bot', appToken: 'xapp-1' }, 'The user token starts with xoxp-'],
                [MessagingProvider.TELEGRAM, { apiId: 'x', apiHash: 'y', phone: '+15550100' }, 'The API ID is a number'],
            ] as const) {
                expect(await client.getMessagingStatus({ provider })).toMatchObject({ state: MessagingState.NOT_CONFIGURED, notifyPolicy: update.notifyPolicy });
                expect((await client.getMessagingConnection({ provider })).status).toMatchObject({ status: 'not-configured' });
                await expect(client.listConversations({ provider })).rejects.toMatchObject({ code: Code.FailedPrecondition });
                await expect(client.updateMessagingConnection({ provider, config })).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: refusal });
            }
        } finally {
            await front.close();
        }
    }, 60_000);
});
