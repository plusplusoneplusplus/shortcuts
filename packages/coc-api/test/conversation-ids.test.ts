import { describe, expect, it } from 'vitest';
import { accountIdPrefix, channelConversationId, networkOf, parseChannelConversationId } from '../src';

describe('conversation ids', () => {
    it('round-trips Teams and Slack channels', () => {
        const teams = { teamId: 'team/1', channelId: '19:general@thread.tacv2' };
        expect(channelConversationId(teams.teamId, teams.channelId)).toBe('channel/team%2F1/19%3Ageneral%40thread.tacv2');
        const slack = { teamId: accountIdPrefix('slack', 'T0ACME'), channelId: 'C0LAUNCH' };
        expect(channelConversationId(slack.teamId, slack.channelId)).toBe('slack/T0ACME/channel/C0LAUNCH');
        for (const ref of [teams, slack]) {
            expect(parseChannelConversationId(channelConversationId(ref.teamId, ref.channelId))).toEqual(ref);
        }
    });

    it('tells chats from channels, and the networks apart', () => {
        for (const id of ['slack/T0ACME/D0JO', 'telegram/1000/g8', '19:alex@unq.gbl.spaces', '', null]) {
            expect(parseChannelConversationId(id)).toBeNull();
        }
        expect(['slack/T0ACME', 'slack/T0ACME/D0JO', 'telegram/1000/u7', '19:slack@thread.v2', 'channel/slack/x', 'telegram'].map(networkOf))
            .toEqual(['slack', 'slack', 'telegram', 'teams', 'teams', 'teams']);
    });
});
