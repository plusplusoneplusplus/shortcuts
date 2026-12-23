import { describe, expect, it } from 'vitest';
import { channelConversationId, isSlackId, parseChannelConversationId, slackTeamId } from '../src';

describe('conversation ids', () => {
    it('round-trips Teams and Slack channels', () => {
        const teams = { teamId: 'team/1', channelId: '19:general@thread.tacv2' };
        expect(channelConversationId(teams.teamId, teams.channelId)).toBe('channel/team%2F1/19%3Ageneral%40thread.tacv2');
        const slack = { teamId: slackTeamId('T0ACME'), channelId: 'C0LAUNCH' };
        expect(channelConversationId(slack.teamId, slack.channelId)).toBe('slack/T0ACME/channel/C0LAUNCH');
        for (const ref of [teams, slack]) {
            expect(parseChannelConversationId(channelConversationId(ref.teamId, ref.channelId))).toEqual(ref);
        }
    });

    it('tells chats from channels, and Slack from Teams', () => {
        for (const id of ['slack/T0ACME/D0JO', '19:alex@unq.gbl.spaces', '', null]) {
            expect(parseChannelConversationId(id)).toBeNull();
        }
        expect(['slack/T0ACME', 'slack/T0ACME/D0JO', '19:slack@thread.v2', 'channel/slack/x'].map(isSlackId)).toEqual([true, true, false, false]);
    });
});
