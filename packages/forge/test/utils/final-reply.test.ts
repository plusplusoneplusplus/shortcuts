import { describe, expect, it } from 'vitest';
import { finalReplyText, latestNoteText } from '@plusplusoneplusplus/coc-native';
import { computeReplyPreview } from '../../src/utils/message-preview';
import type { ConversationTurn, TimelineItem, ToolCall } from '../../src/ai/process-interfaces';
import { restoreTimelineArgs } from '../../src/tool-output-dedupe';

const at = new Date('2026-12-15T10:00:00Z');
const content = (text: string): TimelineItem => ({ type: 'content', timestamp: at, content: text });
const tool = (type: TimelineItem['type'], name: string, extra: Partial<ToolCall> = {}): TimelineItem => ({
    type, timestamp: at, toolCall: { id: name, name, status: 'completed', startTime: at, args: {}, ...extra },
});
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

    it('reads the reply a message was steered into, not the steered user turn after it (regression)', () => {
        const steer: TimelineItem = { type: 'steering', timestamp: at, steeringId: 's1' };
        const steeredUser: ConversationTurn = { ...user('Also check main'), turnIndex: 2, timeline: [steer], optimisticId: 's1', steered: true };
        expect(finalReplyText([user('x'), reply([content('Old plan.'), steer, content('Main is clean too.')]), steeredUser])).toBe('Main is clean too.');
        expect(finalReplyText([user('x'), reply([content('Old plan.'), steer], { streaming: true }), steeredUser])).toBe('');
        expect(finalReplyText([steeredUser])).toBeUndefined();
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

    it('reads the persisted task_complete result when completion args are deduplicated', () => {
        // Same stored shape as the recovered completed turns: start args, then result + argsFrom.
        const timeline: TimelineItem[] = JSON.parse(`[
            {"type":"content","timestamp":"2026-12-17T02:29:52.968Z","content":"Checking the change."},
            {"type":"tool-start","timestamp":"2026-12-17T02:29:52.968Z","toolCall":{"id":"completion","name":"task_complete","status":"running","startTime":"2026-12-17T02:29:52.968Z","args":{"summary":"Fixed the defect. Focused checks passed."}}},
            {"type":"tool-complete","timestamp":"2026-12-17T02:29:52.977Z","toolCall":{"id":"completion","name":"task_complete","status":"completed","startTime":"2026-12-17T02:29:52.977Z","endTime":"2026-12-17T02:29:52.977Z","result":"Fixed the defect. Focused checks passed.","argsFrom":"prev"}}
        ]`);
        restoreTimelineArgs(timeline);
        const turns = [user('Fix the defect'), reply(timeline)];
        expect(finalReplyText(turns)).toBe('Fixed the defect. Focused checks passed.');
    });

    it.each(['task_complete', 'mcp__coc_llm_tools__task_complete', 'coc_llm_tools-task_complete'])(
        'uses the successful %s summary, not prior progress or other tool output', name => {
            expect(finalReplyText([user('Fix it'), reply([
                content('Investigating.'),
                tool('tool-complete', 'Bash', { result: 'Raw tool output' }),
                content('Checking the fix.'),
                tool('tool-start', name, { status: 'running', args: { summary: 'Fixed.' } }),
                tool('tool-complete', name, { result: ' Fixed. ', args: { summary: 'Unused argument.' } }),
                tool('tool-complete', 'react'),
                content(''),
            ])])).toBe('Fixed.');
        },
    );

    it('falls back to completion arguments, but prefers subsequent final prose', () => {
        const done = tool('tool-complete', 'task_complete', { args: { summary: ' Summary. ' } });
        expect(finalReplyText([user('x'), reply([content('Progress.'), done])])).toBe('Summary.');
        expect(finalReplyText([user('x'), reply([done, content(' Final '), content('answer. ')])])).toBe('Final answer.');
    });

    it.each([
        tool('tool-start', 'task_complete', { status: 'running', args: { summary: 'Not finished.' } }),
        tool('tool-failed', 'task_complete', { status: 'failed', args: { summary: 'Not finished.' }, result: 'Tool failure' }),
        tool('tool-complete', 'task_complete', { error: 'Rejected', args: { summary: 'Not finished.' }, result: 'Tool failure' }),
        tool('tool-complete', 'task_complete', { parentToolCallId: 'child-agent', args: { summary: 'Child result.' }, result: 'Child result.' }),
        tool('tool-complete', 'task_complete', { args: { summary: 42 } }),
        tool('tool-complete', 'task_complete', { result: ' ', args: { summary: ' ' } }),
    ])('leaves unusable completion calls empty without borrowing progress (%#)', last => {
        expect(finalReplyText([user('x'), reply([content('Old progress.'), last])])).toBe('');
    });

    it.each([
        [tool('tool-start', 'Bash', { status: 'running' })],
        [tool('tool-complete', 'Bash', { result: 'Raw tool output' })],
        [{ type: 'steering', timestamp: at } satisfies TimelineItem],
        [tool('tool-start', 'task_complete', { status: 'running' }),
            tool('tool-complete', 'task_complete', { args: { summary: '' } })],
    ])('does not reuse a completion before a later real boundary (%#)', (...tail) => {
        expect(finalReplyText([user('x'), reply([
            tool('tool-complete', 'task_complete', { result: 'Earlier task result.' }), ...tail,
        ])])).toBe('');
    });

    it('does not borrow a completion from an earlier request or assistant response', () => {
        const done = reply([tool('tool-complete', 'task_complete', { result: 'Earlier task result.' })]);
        expect(finalReplyText([user('old'), done, user('new')])).toBeUndefined();
        expect(finalReplyText([user('old'), done, user('new'), reply([tool('tool-complete', 'Read')])])).toBe('');
        expect(finalReplyText([user('x'), done, reply([tool('tool-complete', 'Read')])])).toBe('');
        expect(finalReplyText([user('x'), { ...done, streaming: true }])).toBe('');
        expect(finalReplyText([user('x'), { ...done, interrupted: true }])).toBe('');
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
        expect(latestNoteText([user('x')])).toBe('');
        expect(latestNoteText([user('x'), reply([tool('tool-start', 'Bash')])])).toBe('');
    });

    it('never uses the note still streaming, which is cut off mid-sentence (regression: "PR is")', () => {
        const turns = [user('Open the PR'), reply([
            content('Tests pass.'),
            tool('tool-start', 'bash'), tool('tool-complete', 'bash'),
            content('PR is'),
        ], { streaming: true })];
        expect(latestNoteText(turns)).toBe('Tests pass.');
        // The same note counts once the response stops streaming.
        expect(latestNoteText([turns[0], { ...turns[1], streaming: false }])).toBe('PR is');
        // Without a timeline, the growing last paragraph is skipped too.
        expect(latestNoteText([user('x'), { role: 'assistant', content: 'Done one.\n\nPR is', timestamp: at, turnIndex: 1, timeline: [], streaming: true }])).toBe('Done one.');
    });

    it('skips a note that only repeats the next tool call\'s description (regression)', () => {
        const turns = [user('Build it'), reply([
            content('Golden tests added.'),
            tool('tool-start', 'bash'), tool('tool-complete', 'bash'),
            content('Run the native build (debug) in the background; heavy.'),
            tool('tool-start', 'bash', { status: 'running', args: { command: 'npm run build:native', description: 'Run the native build (debug) in the background; heavy' } }),
        ], { streaming: true })];
        expect(latestNoteText(turns)).toBe('Golden tests added.');
    });

    it('keeps the previous request\'s final answer until the running one has a finished note', () => {
        const done = reply([content('Working.'), tool('tool-complete', 'Read'), content('All three bugs are fixed.')]);
        expect(latestNoteText([user('old'), done, user('new')])).toBe('All three bugs are fixed.');
        expect(latestNoteText([user('old'), done, user('new'), reply([content('Half a sen')], { streaming: true })])).toBe('All three bugs are fixed.');
        expect(latestNoteText([user('old'), done, user('new'), reply([content('Looking.'), tool('tool-start', 'Read')], { streaming: true })])).toBe('Looking.');
    });

    // A steered message is its own user turn after the running reply, which keeps writing behind a steering marker.
    const steer: TimelineItem = { type: 'steering', timestamp: at, steeringId: 's1' };
    const steeredUser = (text: string): ConversationTurn => ({ ...user(text), turnIndex: 2, timeline: [steer], optimisticId: 's1', steered: true });

    it('keeps the text written before a steer while nothing has followed it (regression: blank after steer)', () => {
        const running = reply([
            content('Reading the ADO tests.'), tool('tool-start', 'Bash'), tool('tool-complete', 'Bash'),
            content('All remaining ADO test scenarios pass.'), steer,
        ], { streaming: true });
        const turns = [user('Port the ADO provider'), running, steeredUser('Also keep going on the rest')];
        expect(latestNoteText(turns)).toBe('All remaining ADO test scenarios pass.');
        // Once the reply writes past the steer, its newest finished note wins.
        const later = { ...running, timeline: [...running.timeline!, content('Next slice.'), tool('tool-start', 'Read')] };
        expect(latestNoteText([turns[0], later, turns[2]])).toBe('Next slice.');
        // Text cut off mid-sentence by the steer still counts: the steer finished that note.
        expect(latestNoteText([user('x'), reply([content('Half done'), steer], { streaming: true }), steeredUser('y')])).toBe('Half done');
    });

    it('falls back across the steer to the previous request when the running reply has no note', () => {
        const done = reply([content('All three bugs are fixed.')]);
        expect(latestNoteText([user('old'), done, user('new'), reply([tool('tool-start', 'Bash'), steer], { streaming: true }), steeredUser('more')]))
            .toBe('All three bugs are fixed.');
    });

    it('falls back to the previous request\'s newest note when it ended without a final answer', () => {
        const endedOnTool = reply([content('Checked the build.'), tool('tool-start', 'Bash'), tool('tool-complete', 'Bash')]);
        expect(latestNoteText([user('old'), endedOnTool, user('new')])).toBe('Checked the build.');
        const interrupted = reply([content('Partial findings.')], { interrupted: true });
        expect(latestNoteText([user('old'), interrupted, user('new'), reply([], { streaming: true })])).toBe('Partial findings.');
        // ...and further back when that request wrote nothing at all.
        expect(latestNoteText([user('a'), reply([content('First answer.')]), user('b'), reply([tool('tool-complete', 'Bash')]), user('c')])).toBe('First answer.');
    });
});
