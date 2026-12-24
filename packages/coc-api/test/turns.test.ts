import { describe, expect, it } from 'vitest';
import { fromJson, toJson } from '@bufbuild/protobuf';
import { TurnSchema, turnFromProto, turnToProto } from '../src/index';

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

    it('round-trips the server-recorded attachment context', () => {
        const attachmentContext = '\n\n<attached_file name="note.txt" type="text/plain" size="2">\nhi\n</attached_file>';
        const user = { role: 'user' as const, content: 'Read' + attachmentContext, timestamp: turn.timestamp, turnIndex: 4, timeline: [], attachmentContext };
        expect(turnFromProto(fromJson(TurnSchema, toJson(TurnSchema, turnToProto(user))))).toEqual(user);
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
