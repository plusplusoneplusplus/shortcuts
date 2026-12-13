import { describe, expect, it } from 'vitest';
import { codePointRange, codePointRangesOf, plainText, snippetAround, snippetFromMarked } from '../src';

describe('snippetFromMarked', () => {
    it('strips marks and records code-point ranges', () => {
        expect(snippetFromMarked('…the <mark>quick</mark> fox <mark>jumps</mark>')).toEqual({
            snippet: '…the quick fox jumps',
            highlights: [{ start: 5, length: 5 }, { start: 15, length: 5 }],
        });
    });

    it('counts emoji as one code point', () => {
        expect(snippetFromMarked('😀 <mark>hi</mark>').highlights).toEqual([{ start: 2, length: 2 }]);
    });

    it('passes text without marks through', () => {
        expect(snippetFromMarked('plain')).toEqual({ snippet: 'plain', highlights: [] });
    });
});

describe('snippetAround', () => {
    it('finds every case-insensitive match in the excerpt', () => {
        expect(snippetAround('Go to Kyoto. kyoto is nice', 'KYOTO')).toEqual({
            snippet: 'Go to Kyoto. kyoto is nice',
            highlights: [{ start: 6, length: 5 }, { start: 13, length: 5 }],
        });
    });

    it('trims long text around the match with ellipses', () => {
        const text = `${'a'.repeat(100)} needle ${'b'.repeat(100)}`;
        const result = snippetAround(text, 'needle', 10)!;
        expect(result.snippet).toBe(`…${'a'.repeat(9)} needle ${'b'.repeat(9)}…`);
        expect(Array.from(result.snippet).slice(result.highlights[0].start, result.highlights[0].start + 6).join('')).toBe('needle');
    });

    it('returns undefined without a match or query', () => {
        expect(snippetAround('hello', 'bye')).toBeUndefined();
        expect(snippetAround('hello', ' ')).toBeUndefined();
    });
});

describe('plainText', () => {
    it('drops Markdown markers and keeps link text', () => {
        expect(plainText('# Title\n\n**Day 1:** see [the map](https://x.test) and `code`\n- [x] done\n> quote *em*')).toBe('Title\n\nDay 1: see the map and code\ndone\nquote em');
    });

    it('keeps underscores inside words', () => {
        expect(plainText('snake_case_name')).toBe('snake_case_name');
    });

    it('makes snippets plain text', () => {
        expect(snippetAround('**Day 1:** Higashiyama.', 'higashiyama')).toEqual({ snippet: 'Day 1: Higashiyama.', highlights: [{ start: 7, length: 11 }] });
        expect(snippetFromMarked('**Day 1:** <mark>Higashiyama</mark>')).toEqual({ snippet: 'Day 1: Higashiyama', highlights: [{ start: 7, length: 11 }] });
    });
});

describe('code point ranges', () => {
    it('converts a UTF-16 span after an emoji', () => {
        const text = '😀 const x';
        expect(codePointRange(text, 3, 8)).toEqual({ start: 2, length: 5 });
        expect(codePointRange('😀😀', 0, 4)).toEqual({ start: 0, length: 2 });
    });

    it('joins neighbouring matched characters', () => {
        expect(codePointRangesOf('src/server/index.ts', [0, 1, 2, 4, 11, 12])).toEqual([
            { start: 0, length: 3 }, { start: 4, length: 1 }, { start: 11, length: 2 },
        ]);
        expect(codePointRangesOf('😀ab', [2, 3])).toEqual([{ start: 1, length: 2 }]);
    });
});
