/**
 * Ids of messaging conversations that every client and server must build and
 * read the same way. All other parts of a conversation id are opaque.
 */

const SLACK = 'slack/';

/** Whether a conversation or team id belongs to Slack; every other id is Teams'. */
export function isSlackId(id: string): boolean {
    return id.startsWith(SLACK);
}

/** The team id of a Slack workspace; the ids of its conversations start with it. */
export function slackTeamId(workspaceId: string): string {
    return SLACK + encodeURIComponent(workspaceId);
}

export interface ChannelRef {
    teamId: string;
    channelId: string;
}

/** The conversation id of a team's channel: what its messages carry, and its address in the dashboard. */
export function channelConversationId(teamId: string, channelId: string): string {
    return isSlackId(teamId)
        ? `${teamId}/channel/${encodeURIComponent(channelId)}`
        : `channel/${encodeURIComponent(teamId)}/${encodeURIComponent(channelId)}`;
}

/** The channel a conversation id names; `null` for a chat. */
export function parseChannelConversationId(id: string | null): ChannelRef | null {
    const slack = id?.match(/^(slack\/[^/]+)\/channel\/([^/]+)$/);
    const teams = id?.match(/^channel\/([^/]+)\/([^/]+)$/);
    try {
        if (slack) {return { teamId: slack[1], channelId: decodeURIComponent(slack[2]) };}
        if (teams) {return { teamId: decodeURIComponent(teams[1]), channelId: decodeURIComponent(teams[2]) };}
    } catch { /* not one of ours */ }
    return null;
}
