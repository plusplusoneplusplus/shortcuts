import { describe, expect, it } from 'vitest';
import { fromJson, toJson } from '@bufbuild/protobuf';
import { TurnSchema, chatDetailToProto, processFromChat, summaryFromChat, turnFromProto, turnToProto, ChatSchema } from '../src/index';
import { create } from '@bufbuild/protobuf';

const turn = {
    role: 'assistant' as const, content: 'Hi', timestamp: '2026-12-14T10:00:00.000Z', turnIndex: 3,
    timeline: [
        { type: 'content' as const, timestamp: '2026-12-14T10:00:00.000Z', content: 'Hi' },
        { type: 'tool-failed' as const, timestamp: '2026-12-14T10:00:01.000Z', toolCall: { id: 't', name: 'bash', status: 'failed', startTime: '2026-12-14T10:00:00.000Z', endTime: '2026-12-14T10:00:01.000Z', args: { a: { b: [1, null] } }, error: 'boom', parentToolCallId: 'p' } },
        { type: 'steering' as const, timestamp: '2026-12-14T10:00:02.000Z', steeringId: 's', contentOffset: 2 },
    ],
    suggestions: ['next'], streaming: true, provider: 'claude',
    tokenUsage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 3, turnCount: 1 },
};

describe('turn codec', () => {
    it('round-trips a turn through the Connect JSON wire', () => {
        const wire = toJson(TurnSchema, turnToProto(turn));
        expect(turnFromProto(fromJson(TurnSchema, wire))).toEqual(turn);
    });

    it('round-trips a PR auto-fix turn source, with and without a failing count', () => {
        const user = { role: 'user' as const, content: 'The CI for PR #1602 is failing.', timestamp: turn.timestamp, turnIndex: 4, timeline: [] };
        for (const prAutoFix of [
            { kind: 'ci', prNumber: '1602', prUrl: 'https://github.com/o/r/pull/1602', failingChecks: 1 },
            { kind: 'ci', prNumber: '1602', failingChecks: 0 },
            { kind: 'conflict', prNumber: '1623' },
        ]) {
            const input = { ...user, turnSource: { source: 'trigger', triggerId: 't', deliveryId: 'd', prAutoFix } };
            const wire = toJson(TurnSchema, turnToProto(input));
            expect(turnFromProto(fromJson(TurnSchema, wire))).toEqual(input);
        }
    });

    it('skips timeline items of unknown types', () => {
        const t = turnToProto({ ...turn, timeline: [{ type: 'mystery', timestamp: turn.timestamp }] });
        expect(t.timeline).toEqual([]);
    });
});

describe('chat detail', () => {
    it('rebuilds a summaries entry', () => {
        const entry = {
            id: 'c', workspaceId: 'ws', status: 'running', type: 'chat', startTime: '2026-12-14T10:00:00.000Z', promptPreview: 'p',
            title: 'T', customTitle: 'C', lastReplyPreview: 'r', liveStatus: 'l', pendingAskUserCount: 2, duration: 5, mode: 'ask',
            resolution: { resolved: false, at: '2026-12-14T11:00:00.000Z' }, botControl: { state: 'active', source: 'teams', controllerLabel: 'x' },
        };
        const chat = create(ChatSchema, { id: 'c', createdAt: { seconds: BigInt(Date.parse(entry.startTime) / 1000) }, detail: chatDetailToProto(entry) });
        expect(summaryFromChat(chat)).toEqual(entry);
    });

    it('carries unknown process keys in extra', () => {
        const record = { id: 'c', type: 'chat', status: 'completed', promptPreview: 'p', fullPrompt: 'f', groupMetadata: { g: 1 }, stale: true };
        const chat = create(ChatSchema, { id: 'c', detail: chatDetailToProto(record, { full: true }) });
        expect(processFromChat(chat)).toMatchObject({ fullPrompt: 'f', groupMetadata: { g: 1 }, stale: true });
    });
});
