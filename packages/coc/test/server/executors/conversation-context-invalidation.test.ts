import { describe, expect, it } from 'vitest';
import type { ConversationTurn } from '@plusplusoneplusplus/forge';
import { hasCompactionSince, hasProviderCompaction } from '../../../src/server/executors/conversation-context-invalidation';

function turn(turnIndex: number, fields: Partial<ConversationTurn> = {}): ConversationTurn {
    return { role: 'user', content: '', timestamp: new Date(Date.UTC(2026, 0, 1)), turnIndex, timeline: [], ...fields };
}

function compactedReply(turnIndex: number, phase: 'started' | 'completed' | 'failed'): ConversationTurn {
    return turn(turnIndex, {
        role: 'assistant',
        timeline: [{ type: 'compaction', timestamp: new Date(), compaction: { id: 'c1', phase, trigger: 'threshold' } }],
    });
}

describe('provider compaction invalidates injected context', () => {
    it('detects only a completed provider compaction on an assistant turn', () => {
        expect(hasProviderCompaction(compactedReply(1, 'completed'))).toBe(true);
        expect(hasProviderCompaction(compactedReply(1, 'started'))).toBe(false);
        expect(hasProviderCompaction(compactedReply(1, 'failed'))).toBe(false);
        expect(hasProviderCompaction({ ...compactedReply(1, 'completed'), role: 'user' })).toBe(false);
        expect(hasProviderCompaction(undefined)).toBe(false);
    });

    it('counts a provider compaction after the injected turn, not before it', () => {
        const turns = [turn(0), compactedReply(1, 'completed'), turn(2), turn(3, { role: 'assistant' })];
        expect(hasCompactionSince(turns, 0, turns[0].timestamp, undefined)).toBe(true);
        expect(hasCompactionSince(turns, 2, turns[2].timestamp, undefined)).toBe(false);
    });
});
