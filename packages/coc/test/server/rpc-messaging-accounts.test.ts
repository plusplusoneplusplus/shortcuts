/** The connected Slack and Telegram accounts that this process has. */
import { AccountChatsRuntime } from '../../src/server/messaging/account-chats-runtime';
import { slackNetwork, telegramNetwork } from '../../src/server/messaging/chat-networks';
import { accountChatsOf } from '../../src/server/rpc/messaging-accounts';
import { accountChatsSuite } from '../helpers/account-chats-suite';

accountChatsSuite(({ dataDir, slackApiUrl, telegramMockAddress }) => {
    const accounts = [slackNetwork(slackApiUrl), telegramNetwork(telegramMockAddress)]
        .map(network => new AccountChatsRuntime({ dataDir, network, retryDelayMs: 20 }));
    return { accounts: accounts.map(accountChatsOf), connections: { accounts }, close: () => accounts.forEach(account => account.dispose()) };
});
