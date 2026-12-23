/**
 * The Slack and Telegram accounts owned by coc-server
 * (COC_STORE_OWNER_ACCOUNT_CHATS=server) must do what Node's do: the suite of
 * the Node accounts runs against a coc-server, live events included. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import { describe } from 'vitest';
import { accountChatsFrontRegistration, FrontAccountChats } from '../../src/server/messaging/front-account-chats';
import { accountChatsSuite } from '../helpers/account-chats-suite';
import { rustFrontUnavailable, startFrontBesideStandIn } from './targets';

const why = rustFrontUnavailable();

describe.skipIf(why !== undefined)(`Rust front Slack and Telegram accounts${why ? ` [skipped: ${why}]` : ''}`, () => {
    accountChatsSuite(async options => {
        const front = await startFrontBesideStandIn({ COC_STORE_OWNER_ACCOUNT_CHATS: 'server' });
        const accountChats = new FrontAccountChats({ ...options, channel: front.channel });
        await front.serveEvents([accountChatsFrontRegistration({ accountChats })]);
        return {
            accounts: [accountChats], connections: { frontAccounts: accountChats },
            close: async () => {
                accountChats.dispose();
                await front.close();
            },
        };
    });
});
