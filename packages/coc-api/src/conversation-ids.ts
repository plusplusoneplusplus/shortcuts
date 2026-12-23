/**
 * Ids of messaging conversations that every client and server must build and
 * read the same way. All other parts of a conversation id are opaque.
 */

import { MessagingProvider } from './gen/coc/v1/messaging_pb';

/** The networks of the Messages view. */
export type ChatNetwork = 'teams' | 'slack' | 'telegram';
/** The networks other than Teams: an account of one is connected in Admin, and its ids start with the network's name. */
export type AccountNetwork = Exclude<ChatNetwork, 'teams'>;

export const CHAT_NETWORKS: Readonly<Record<ChatNetwork, { name: string; provider: MessagingProvider }>> = {
    teams: { name: 'Teams', provider: MessagingProvider.TEAMS },
    slack: { name: 'Slack', provider: MessagingProvider.SLACK },
    telegram: { name: 'Telegram', provider: MessagingProvider.TELEGRAM },
};
export const ACCOUNT_NETWORKS: readonly AccountNetwork[] = ['slack', 'telegram'];

/** The network a conversation or team id belongs to. */
export function networkOf(id: string): ChatNetwork {
    return ACCOUNT_NETWORKS.find(network => id.startsWith(`${network}/`)) ?? 'teams';
}

/** What the ids of an account's conversations start with. A Slack workspace's is also its team id. */
export function accountIdPrefix(network: AccountNetwork, accountId: string): string {
    return `${network}/${encodeURIComponent(accountId)}`;
}

export interface ChannelRef {
    teamId: string;
    channelId: string;
}

/** The conversation id of a team's channel: what its messages carry, and its address in the dashboard. */
export function channelConversationId(teamId: string, channelId: string): string {
    return networkOf(teamId) === 'teams'
        ? `channel/${encodeURIComponent(teamId)}/${encodeURIComponent(channelId)}`
        : `${teamId}/channel/${encodeURIComponent(channelId)}`;
}

/** The channel a conversation id names; `null` for a chat. */
export function parseChannelConversationId(id: string | null): ChannelRef | null {
    if (!id) {return null;}
    const [, teamId, channelId] = id.match(networkOf(id) === 'teams' ? /^channel\/([^/]+)\/([^/]+)$/ : /^([^/]+\/[^/]+)\/channel\/([^/]+)$/) ?? [];
    if (!teamId) {return null;}
    try {
        return { teamId: networkOf(id) === 'teams' ? decodeURIComponent(teamId) : teamId, channelId: decodeURIComponent(channelId) };
    } catch {
        return null;
    }
}
