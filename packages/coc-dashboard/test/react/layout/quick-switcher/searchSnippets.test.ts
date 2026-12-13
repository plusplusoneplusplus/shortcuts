import { describe, expect, it } from 'vitest';
import { plainSnippetText, snippetParts } from '../../../../src/react/layout/quick-switcher/searchSnippets';

const text = (snippet: string) => snippetParts(snippet).map((p) => p.text).join('');

describe('search snippets', () => {
    it('separates paragraphs instead of gluing them together', () => {
        expect(text('…the referenced conversation.\n\n<mark>Shortcuts</mark> still builds…'))
            .toBe('…the referenced conversation. … Shortcuts still builds…');
    });

    it('drops markdown headings, emphasis, code and list markers', () => {
        expect(plainSnippetText('## Plan\n- **Fix** the `build`\n1. Ship _it_\n> quoted'))
            .toBe('Plan … Fix the build … Ship it … quoted');
    });

    it('turns table rows into cells and drops separator rows', () => {
        expect(plainSnippetText('| Name | Size |\n|---|:--:|\n| a | 1 |'))
            .toBe('Name · Size … a · 1');
    });

    it('keeps link text only', () => {
        expect(plainSnippetText('see [the docs](https://example.com/x) now')).toBe('see the docs now');
    });

    it('keeps highlights on the cleaned text, including inside a heading', () => {
        expect(snippetParts('## <mark>Shortcuts</mark> plan\n| <mark>ci</mark> | ok |')).toEqual([
            { text: 'Shortcuts', hit: true },
            { text: ' plan … ', hit: false },
            { text: 'ci', hit: true },
            { text: ' · ok', hit: false },
        ]);
    });

    it('drops markup other than highlights', () => {
        expect(snippetParts('a <b>b</b> <mark>c</mark>')).toEqual([
            { text: 'a b ', hit: false },
            { text: 'c', hit: true },
        ]);
    });
});
