import { describe, expect, it } from 'vitest';
import { leadToFirstHit, plainSnippetText, snippetParts } from '../../../../src/react/layout/quick-switcher/searchSnippets';

const text = (snippet: string) => snippetParts(snippet).map((p) => p.text).join('');

describe('search snippets', () => {
    it('separates paragraphs instead of gluing them together', () => {
        expect(text('…the referenced conversation.\n\n<mark>Shortcuts</mark> still builds…'))
            .toBe('…the referenced conversation. … Shortcuts still builds…');
    });

    it('puts the space back between sentences saved without a break', () => {
        expect(plainSnippetText("How can I help.I'm using the conversation.Shortcuts is open"))
            .toBe("How can I help. I'm using the conversation. Shortcuts is open");
        expect(plainSnippetText('Version 1.2 of Node.js and U.S.A stay as they are'))
            .toBe('Version 1.2 of Node.js and U.S.A stay as they are');
        expect(snippetParts('I can help.<mark>Shortcuts</mark> works')).toEqual([
            { text: 'I can help. ', hit: false },
            { text: 'Shortcuts', hit: true },
            { text: ' works', hit: false },
        ]);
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

    it('moves the first highlight near the start so one line shows it', () => {
        const parts = leadToFirstHit(snippetParts('We looked at the store replacement path for a while before the <mark>restart</mark> loop showed up'));
        const line = parts.map(p => p.text).join('');
        expect(line.startsWith('…')).toBe(true);
        expect(line.indexOf('restart')).toBeLessThanOrEqual(26);
        expect(parts.find(p => p.hit)).toEqual({ text: 'restart', hit: true });
        expect(parts[0].text).toBe('…for a while before the ');
    });

    it('keeps a short lead and snippets with no highlight unchanged', () => {
        expect(leadToFirstHit(snippetParts('a <mark>b</mark> c'))).toEqual(snippetParts('a <mark>b</mark> c'));
        expect(leadToFirstHit(snippetParts('no highlight here at all, only a long line of text'))).toEqual(snippetParts('no highlight here at all, only a long line of text'));
    });
});
