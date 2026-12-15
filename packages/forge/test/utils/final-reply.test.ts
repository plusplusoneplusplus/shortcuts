import { describe, expect, it } from 'vitest';
import { finalReplyText, latestNoteText } from '../../src/utils/final-reply';
import { computeReplyPreview } from '../../src/utils/message-preview';
import type { ConversationTurn, TimelineItem } from '../../src/ai/process-interfaces';

const at = new Date('2026-12-15T10:00:00Z');
const content = (text: string): TimelineItem => ({ type: 'content', timestamp: at, content: text });
const tool = (type: TimelineItem['type'], name: string): TimelineItem => ({ type, timestamp: at, toolCall: { id: name, name, status: 'completed', startTime: at, args: {} } as never });
const user = (text: string): ConversationTurn => ({ role: 'user', content: text, timestamp: at, turnIndex: 0, timeline: [] });
const reply = (timeline: TimelineItem[], extra: Partial<ConversationTurn> = {}): ConversationTurn => ({
    role: 'assistant', content: timeline.map(i => i.content ?? '').join(''), timestamp: at, turnIndex: 1, timeline, ...extra,
});

describe('finalReplyText', () => {
    it('uses the text after the last tool call, not the opening narration (regression)', () => {
        const turns = [user('Audit refactoring plans'), reply([
            content("I'll first inventory existing refactoring plans, then check each against main."),
            tool('tool-start', 'Bash'), tool('tool-complete', 'Bash'),
            content('Now reading the plans.'),
            tool('tool-start', 'Read'), tool('tool-complete', 'Read'),
            content('## Outcome\n\n**Two of five plans are stale:** the store split and the route rename already merged.'),
            tool('tool-start', 'mcp__coc_llm_tools__suggest_follow_ups'), tool('tool-complete', 'mcp__coc_llm_tools__suggest_follow_ups'),
            content(''),
        ])];
        const text = finalReplyText(turns);
        expect(text).toBe('## Outcome\n\n**Two of five plans are stale:** the store split and the route rename already merged.');
        expect(computeReplyPreview(text)).toBe('Two of five plans are stale: the store split and the route rename already merged.');
        // The old source (start of the whole turn) shows the narration instead.
        expect(computeReplyPreview(turns[1].content)).toMatch(/^I'll first inventory/);
    });

    it('is empty when the run ended on a tool call, was interrupted or is streaming', () => {
        expect(finalReplyText([user('x'), reply([content('Working.'), tool('tool-start', 'Bash')])])).toBe('');
        expect(finalReplyText([user('x'), reply([content('Done.')], { interrupted: true })])).toBe('');
        expect(finalReplyText([user('x'), reply([content('Done.')], { streaming: true })])).toBe('');
    });

    it('resets on a steer and skips display-only turns', () => {
        const steered = reply([content('Old plan.'), { type: 'steering', timestamp: at }, content('New answer.')]);
        expect(finalReplyText([user('x'), steered, reply([content('note')], { displayOnly: true })])).toBe('New answer.');
    });

    it('uses plain content without a timeline, and is undefined with no reply to the latest request', () => {
        expect(finalReplyText([user('x'), { ...reply([]), content: ' Plain answer. ' }])).toBe('Plain answer.');
        expect(finalReplyText([user('x')])).toBeUndefined();
        expect(finalReplyText([])).toBeUndefined();
    });
});

describe('latestNoteText', () => {
    it('is the newest note of a running reply, not the notes glued together', () => {
        const turns = [user('Check the sandbox'), reply([
            content("I'll start by looking at the sandbox."),
            tool('tool-start', 'Bash'), tool('tool-complete', 'Bash'),
            content('No install is running.'),
            tool('tool-start', 'Read'),
            content(' '),
        ], { streaming: true })];
        expect(latestNoteText(turns)).toBe('No install is running.');
        expect(computeReplyPreview(latestNoteText(turns))).toBe('No install is running.');
    });

    it('takes the newest paragraph when the reply has no timeline, and nothing without a reply', () => {
        expect(latestNoteText([user('x'), { role: 'assistant', content: 'One.\n\nTwo.', timestamp: at, turnIndex: 1, timeline: [] }])).toBe('Two.');
        expect(latestNoteText([user('x')])).toBeUndefined();
        expect(latestNoteText([user('x'), reply([tool('tool-start', 'Bash')])])).toBeUndefined();
    });
});
