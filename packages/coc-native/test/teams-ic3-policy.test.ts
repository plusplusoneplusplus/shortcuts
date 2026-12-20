import { describe, expect, it } from 'vitest';
import { graphMessagePayload, graphPageUrl, graphPageValid, graphReactionUrl, graphRetryAfterMs } from '../src/teams-graph-request';
import { graphHtmlToText, graphHttpFailure } from '../src/teams-graph-policy';
import { mcpRetryAfterMs, mcpShouldRestartSession, mcpSseLastData } from '../src/teams-mcp-policy';
import { parseTrouterFrameNative, trouterRegistrarFailure, trouterRetryDelayMs } from '../src/teams-trouter-rules';
import { azureCliSignedInUserId } from '../src/teams-azure-cli';
import {
    ic3AccountPinValid, ic3ChannelReactionCheck, ic3RegionValid, ic3ReactionRetryWait, ic3RunFailure, ic3SendCheck, ic3Support,
} from '../src/teams-ic3-client';
import { teamsValidateAction } from '../src/teams-action-policy';
import {
    ic3DirectTargetValid, ic3FailureMapping, ic3OneOnOneVerified, ic3RequestWrites, ic3SourceChatValid, ic3SourceReaction, ic3ThreadRootValid,
} from '../src/teams-ic3-policy';

const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const RECIPIENT = '33333333-3333-4333-8333-333333333333';

describe('teams IC3 policy (real addon)', () => {
    it('validates source chats and thread roots', () => {
        expect(ic3SourceChatValid('48:notes')).toBe(true);
        expect(ic3SourceChatValid('19:abc@thread.v2')).toBe(true);
        expect(ic3SourceChatValid('19:a b@thread.v2')).toBe(false);
        expect(ic3ThreadRootValid('19:abc@thread.v2', '1700000000000')).toBe(true);
        expect(ic3ThreadRootValid('48:notes', '1')).toBe(false);
    });

    it('validates direct targets and 1:1 evidence', () => {
        expect(ic3DirectTargetValid('19:x@thread.v2', 'c', 'c', RECIPIENT)).toBe(true);
        expect(ic3DirectTargetValid('19:x@thread.v2', undefined, 'c', RECIPIENT)).toBe(false);
        const verified = { chatId: '19:x@thread.v2', chatType: 'oneOnOne', memberIds: [ACCOUNT, RECIPIENT], connectionId: 'c' };
        expect(ic3OneOnOneVerified(verified, '19:x@thread.v2', 'c', ACCOUNT, RECIPIENT)).toBe(true);
        expect(ic3OneOnOneVerified({ ...verified, memberIds: [ACCOUNT, RECIPIENT, 'x'] }, '19:x@thread.v2', 'c', ACCOUNT, RECIPIENT)).toBe(false);
    });

    it('maps native failures and write requests', () => {
        expect(ic3FailureMapping('Network', 429, 'Unknown')).toEqual({ code: 'rate-limited', outcome: 'unknown', retryable: true });
        expect(ic3FailureMapping('Timeout', undefined, 'NotAttempted')).toEqual({ code: 'timeout', outcome: 'not-attempted', retryable: false });
        expect(ic3RequestWrites('sendTyping')).toBe(true);
        expect(ic3RequestWrites('listChats')).toBe(false);
    });

    it('maps reactions', () => {
        expect(ic3SourceReaction('checkmark')).toBe('2714_heavycheckmark');
        expect(ic3SourceReaction('toString')).toBeNull();
    });

    it('validates Teams actions through the addon', () => {
        const body = { content: 'hi', contentType: 'text' };
        expect(teamsValidateAction({ kind: 'send', destination: { kind: 'self' }, body }, 'c')).toBeNull();
        expect(teamsValidateAction({ kind: 'send', destination: { kind: 'chat', chatId: '48:notes' }, body }, 'c'))
            .toEqual({ message: 'Invalid Teams destination', code: 'invalid-target' });
    });

    it('applies Graph rules through the addon', () => {
        expect(graphHtmlToText('<p>a<br/>b</p>')).toBe('a\nb\n');
        expect(graphHttpFailure(429)).toEqual({ code: 'rate-limited', outcome: 'rejected' });
    });

    it('builds Graph requests through the addon', () => {
        const base = 'https://graph.microsoft.com/beta';
        expect(graphPageUrl(base, 't', 'c', undefined, 'https://evil.test/x', 50, false)).toBeNull();
        expect(graphPageUrl(base, 't', 'c', undefined, undefined, 5, false)).toBe(`${base}/teams/t/channels/c/messages?$top=5`);
        expect(graphReactionUrl(base, 't', 'c', '2', '1')).toBe(`${base}/teams/t/channels/c/messages/1/replies/2/setReaction`);
        expect(graphMessagePayload('x', 'text', [{ aadId: 'a', displayName: 'A' }]))
            .toMatchObject({ body: { content: 'x', contentType: 'text' }, mentions: [{ id: 0 }] });
        expect(graphPageValid({ value: [{ id: '1' }] })).toBe(true);
        expect(graphPageValid({ value: [{ id: '' }] })).toBe(false);
        expect(graphRetryAfterMs('2', 0)).toBe(2000);
    });

    it('applies MCP transport rules through the addon', () => {
        expect(mcpRetryAfterMs('2', 0)).toBe(2000);
        expect(mcpSseLastData('data: a\n\ndata: b\n')).toBe('b');
        expect(mcpShouldRestartSession(404, true, true, 'tools/call')).toBe(true);
    });

    it('applies Trouter rules through the addon', () => {
        const frame = parseTrouterFrameNative('3:::{"id":1,"body":{"type":"eventmessage","resourceType":"newmessage","resource":{"to":"19:a@thread.v2"}}}');
        expect(frame.message).toMatchObject({ kind: 'message', conversationId: '19:a@thread.v2' });
        expect(() => parseTrouterFrameNative('0::')).toThrow();
        expect(trouterRegistrarFailure(429, '3', 0)).toEqual({ code: 'rate-limited', retryAfterMs: 3000 });
        expect(trouterRetryDelayMs(0, 0, 0)).toBe(250);
    });

    it('applies IC3 client rules through the addon', () => {
        expect(ic3RegionValid('emea')).toBe(true);
        expect(ic3RegionValid('mars')).toBe(false);
        expect(ic3AccountPinValid('11111111-1111-4111-8111-111111111111', 'nope')).toBe(false);
        expect(ic3ChannelReactionCheck(undefined, '1')).toMatchObject({ outcome: 'not-attempted' });
        expect(ic3ReactionRetryWait(0, false, 'rejected', undefined)).toBeNull();
        expect(ic3SendCheck({
            conversationId: '19:a@thread.v2', hasReply: false, hasMentions: false, hasSourceAccess: false,
            hasExpectedAccount: false, hasVerifyChat: false, text: 'hi',
        })).toMatchObject({ outcome: 'not-attempted' });
        expect(ic3RunFailure({ aborted: true, timedOut: false, writeStarted: false, kind: 'other' }))
            .toMatchObject({ outcome: 'not-attempted' });
        expect(ic3Support('{"kind":"nope"}', 'c', true)).toBe('unavailable');
    });

    it('fails the Azure CLI user lookup closed when cancelled', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(azureCliSignedInUserId(controller.signal)).rejects.toThrow('IdentityVerificationFailed');
    });
});
