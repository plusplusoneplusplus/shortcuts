import { describe, expect, it } from 'vitest';
import { deferSteeringCuts, type SteeringCutItem } from '../../src/coc/steering-cuts';

const content = (text: string): SteeringCutItem => ({ type: 'content', content: text });
const marker = (id: string) => ({ type: 'steering', steeringId: id });
const tool = (type: string) => ({ type });

/** The timeline as text: content joined, `|id|` where a marker sits, `[type]` for events. */
const show = (items: ReadonlyArray<SteeringCutItem & { steeringId?: string }>) => items.map(item =>
    item.type === 'content' ? item.content : item.type === 'steering' ? `|${item.steeringId}|` : `[${item.type}]`).join('');

describe('deferSteeringCuts', () => {
    it('moves a marker that landed inside a markdown link to the end of the text (regression: split orchestrator reply)', () => {
        const timeline = [
            content('Layer 4 opened [shortcuts#2056](https://github.com/o/r/pull/2056'),
            marker('a'),
            content('), its first area PR.'),
            tool('tool-start'),
            content('The utils slice is in review.'),
        ];
        expect(show(deferSteeringCuts(timeline))).toBe(
            'Layer 4 opened [shortcuts#2056](https://github.com/o/r/pull/2056), its first area PR.|a|[tool-start]The utils slice is in review.');
    });

    it('moves a mid-text marker to the end of the turn when no other boundary follows', () => {
        expect(show(deferSteeringCuts([content('Half a sen'), marker('a'), content('tence.')]))).toBe('Half a sentence.|a|');
    });

    it('cuts at the next paragraph break, where a new reply message starts', () => {
        const out = deferSteeringCuts([content('First answer, mid'), marker('a'), content(' sentence.\n\nReply to the steer.')]);
        expect(show(out)).toBe('First answer, mid sentence.\n\n|a|Reply to the steer.');
        expect(out.filter(item => item.type === 'content')).toHaveLength(3);
    });

    it('finds a paragraph break that straddles two chunks', () => {
        expect(show(deferSteeringCuts([content('Done.\n'), marker('a'), content('\nNext.')]))).toBe('Done.\n\n|a|Next.');
    });

    it('never cuts at a blank line inside a code fence', () => {
        const out = deferSteeringCuts([content('Run:\n```sh\nnpm ci'), marker('a'), content('\n\nnpm test\n```\n\nAfter.')]);
        expect(show(out)).toBe('Run:\n```sh\nnpm ci\n\nnpm test\n```\n\n|a|After.');
    });

    it('keeps markers that already sit at a boundary', () => {
        expect(show(deferSteeringCuts([marker('a'), content('Answer.')]))).toBe('|a|Answer.');
        expect(show(deferSteeringCuts([content('Para.\n\n'), marker('a'), content('Next.')]))).toBe('Para.\n\n|a|Next.');
        expect(show(deferSteeringCuts([content('Text.'), tool('tool-start'), marker('a'), content('More.')])))
            .toBe('Text.[tool-start]|a|More.');
    });

    it('keeps several deferred markers in order and loses nothing', () => {
        const timeline = [content('One '), marker('a'), content('two '), marker('b'), content('three.'), tool('tool-complete')];
        const out = deferSteeringCuts(timeline);
        expect(show(out)).toBe('One two three.|a||b|[tool-complete]');
        expect(out).toHaveLength(timeline.length);
    });

    it('returns timelines without markers unchanged', () => {
        const timeline = [content('a'), tool('tool-start')];
        expect(deferSteeringCuts(timeline)).toEqual(timeline);
    });
});
