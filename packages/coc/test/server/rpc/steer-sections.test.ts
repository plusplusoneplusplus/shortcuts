import { describe, expect, it } from 'vitest';
import type { ConversationTurn, TimelineItem } from '@plusplusoneplusplus/forge';
import { steerSections } from '../../../src/server/rpc/steer-sections';

const at = new Date(Date.UTC(2026, 11, 20, 18, 24));
const text = (content: string): TimelineItem => ({ type: 'content', content, timestamp: at });
const steer = (steeringId: string): TimelineItem => ({ type: 'steering', steeringId, timestamp: at });
const result = (turnIndex: number, id: string): ConversationTurn => ({
    role: 'user', content: `result ${id}`, turnIndex, timestamp: at, optimisticId: id, steered: true, timeline: [steer(id)],
} as ConversationTurn);
const reply = (timeline: TimelineItem[]): ConversationTurn => ({
    role: 'assistant', turnIndex: 1, timestamp: at, timeline,
    content: timeline.map(i => i.content ?? '').join(''),
} as ConversationTurn);

describe('steerSections: steers that arrive mid-text', () => {
    it('keeps the interrupted text whole and shows the steered result after it (regression: split orchestrator reply)', () => {
        const call = { id: 'c1', name: 'send_message', status: 'completed' as const, startTime: at };
        const sections = steerSections([
            reply([
                text('Layer 4 forge part A Rust port opened [shortcuts#2056](https://github.com/o/r/pull/2056'),
                steer('r2'),
                text('), its first area PR.'),
                { type: 'tool-start', timestamp: at, toolCall: call },
                { type: 'tool-complete', timestamp: at, toolCall: call },
                text('\n\nThe utils slice is in review.'),
            ]),
            result(2, 'r2'),
        ]);
        expect(sections.map(s => [s.id, s.turn.content])).toEqual([
            ['t1', 'Layer 4 forge part A Rust port opened [shortcuts#2056](https://github.com/o/r/pull/2056), its first area PR.'],
            ['t2', 'result r2'],
            ['t1.1', '\n\nThe utils slice is in review.'],
        ]);
        // The send_message call started after the steer showed, so it is with the text after it.
        expect(sections[2].turn.timeline?.map(i => i.type)).toEqual(['tool-start', 'tool-complete', 'content']);
    });

    it('still cuts where a steer arrived between messages', () => {
        const sections = steerSections([reply([text('Done.\n\n'), steer('r2'), text('Next.')]), result(2, 'r2')]);
        expect(sections.map(s => s.turn.content)).toEqual(['Done.\n\n', 'result r2', 'Next.']);
    });
});
