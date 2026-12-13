import { describe, expect, it } from 'vitest';
import { snippetAround, snippetFromMarked } from '../src';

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
