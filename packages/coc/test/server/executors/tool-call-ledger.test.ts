import { describe, it, expect } from 'vitest';
import type { ConversationTurn, TimelineItem } from '@plusplusoneplusplus/forge';
import { createToolCallLedger } from '@plusplusoneplusplus/coc-native';

function item(
    type: TimelineItem['type'],
    id: string,
    name: string,
    extra: { result?: string; error?: string; parentToolCallId?: string } = {},
): TimelineItem {
    const status = type === 'tool-start' ? 'running' : type === 'tool-complete' ? 'completed' : 'failed';
    return {
        type,
        timestamp: new Date(),
        toolCall: { id, name, status, startTime: new Date(), args: {}, ...extra },
    };
}

function turn(turnIndex: number, timeline: TimelineItem[]): ConversationTurn {
    return { role: 'assistant', content: '', timestamp: new Date(), turnIndex, timeline };
}

describe('createToolCallLedger', () => {
    it('merges stored turns before the live buffer and dedupes by id (live wins)', async () => {
        const ledger = createToolCallLedger({
            getLiveTimeline: () => [
                item('tool-complete', 'c', 'bash', { result: 'live' }),
                item('tool-start', 'd', 'view'),
            ],
            getStoredTurns: async () => [
                turn(0, [item('tool-complete', 'a', 'bash', { result: 'old' })]),
                // A throttled flush of the current turn already stored `c` as running.
                turn(1, [item('tool-start', 'c', 'bash')]),
            ],
        });
        const entries = await ledger.list({ scope: 'any' });
        expect(entries.map(e => [e.id, e.status, e.current])).toEqual([
            ['a', 'completed', false],
            ['c', 'completed', true],
            ['d', 'running', true],
        ]);
        expect(entries.find(e => e.id === 'c')?.result).toBe('live');
    });
});
