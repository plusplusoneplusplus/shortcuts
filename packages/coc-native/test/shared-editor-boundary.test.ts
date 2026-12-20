import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as browserAnchor from 'browser-editor-anchor';
import * as browserParser from 'browser-editor-parsing';
import * as browserText from 'browser-text-matching';
import * as native from '../src/shared-editor';
import { renderSharedEditorTypes } from '../scripts/shared-editor-types.mjs';

const documents = [
    '', ' \uFEFF\t\n', 'one\ntwo\nthree', 'one\r\ntwo\r\nthree', 'one\rtwo\rthree',
    'alpha target omega\nalpha target beta\nfinal', '# Heading\n\n  target \n\nend',
    'before \u{1f600} cafe\u0301\nselected \u65e5\u672c text\nend \u{1f600}',
    'lone \ud800 surrogate\nlow \udc00 text\nlast',
];

describe('editor Rust boundary', () => {
    it('preserves UTF-16 selection, hashes and all relocation strategies across edits', () => {
        for (const content of documents) {
            for (const config of [undefined, { contextCharsBefore: 5, contextCharsAfter: 8, minSimilarityThreshold: 0.6, maxLineSearchDistance: 2 }]) {
                const lines = browserText.splitIntoLines(content);
                for (let line = 1; line <= lines.length; line++) {
                    for (const [start, end] of [[1, lines[line - 1].length + 1], [2, 3], [6, 2], [-2, 2]]) {
                        const anchor = browserAnchor.createAnchorData(content, line, line, start, end, config);
                        expect(native.createAnchorData(content, line, line, start, end, config)).toStrictEqual(anchor);
                        for (const edited of [content, 'inserted\n' + content, content + '\n' + content, content.replace(/selected|target/g, 'changed'), 'unrelated']) {
                            expect(native.relocateAnchorPosition(edited, anchor, config), JSON.stringify({ content, edited, line, start, end }))
                                .toStrictEqual(browserAnchor.relocateAnchorPosition(edited, anchor, config));
                            expect(native.needsRelocationCheck(edited, anchor, line, line, start, end))
                                .toBe(browserAnchor.needsRelocationCheck(edited, anchor, line, line, start, end));
                        }
                    }
                }
                const last = lines.length;
                expect(native.extractTextFromSelection(content, 1, last, 2, 4))
                    .toBe(browserAnchor.extractTextFromSelection(content, 1, last, 2, 4));
            }
        }
        const anchor = browserAnchor.createAnchorData('one\ntwo', 2, 2, 1, 4);
        const anchors = new Map([['a', anchor], ['b', anchor]]);
        expect(native.batchRelocateAnchors('new\none\ntwo', anchors))
            .toStrictEqual(browserAnchor.batchRelocateAnchors('new\none\ntwo', anchors));
    });

    it('matches shared matching primitives, context and fuzzy scores', () => {
        for (const a of documents) {
            expect(native.hashText(a)).toBe(browserText.hashText(a));
            expect(native.normalizeText(a)).toBe(browserText.normalizeText(a));
            const lines = browserText.splitIntoLines(a);
            expect(native.splitIntoLines(a)).toEqual(lines);
            for (const offset of [-1, 0, 1, a.length, a.length + 50]) {
                expect(native.offsetToLineColumn(a, offset)).toEqual(browserText.offsetToLineColumn(a, offset));
                expect(native.extractContext(a, offset, offset + 4)).toEqual(browserText.extractContext(a, offset, offset + 4));
            }
            for (const b of ['', 'one', 'target', '\u{1f600}', '\ud800', '\n', a]) {
                expect(native.levenshteinDistance(a, b)).toBe(browserText.levenshteinDistance(a, b));
                expect(native.calculateSimilarity(a, b)).toBe(browserText.calculateSimilarity(a, b));
                expect(native.findAllOccurrences(a, b)).toEqual(browserText.findAllOccurrences(a, b));
                expect(native.findFuzzyMatch(a, b, 1)).toEqual(browserText.findFuzzyMatch(a, b, 1));
                const anchor = browserAnchor.createAnchorData(a, 1, 1, 1, 4);
                expect(native.scoreMatch(a, 2, b.length, anchor)).toBe(browserText.scoreMatch(a, 2, b.length, anchor));
            }
            for (const line of [0, 1, lines.length, lines.length + 5]) {
                expect(native.getCharOffset(lines, line, 3)).toBe(browserText.getCharOffset(lines, line, 3));
            }
        }
        expect(native.extractTextFromSelection('\u{1f600}', 1, 1, 1, 2)).toBe('\ud83d');
        for (const line of [0, -1, 1.5, 99, Number.POSITIVE_INFINITY, Number.NaN]) {
            expect(native.extractTextFromSelection('one\ntwo', line, line, 1, 4))
                .toBe(browserAnchor.extractTextFromSelection('one\ntwo', line, line, 1, 4));
        }
    });

    it('matches complete structural parsing, table boundaries and UTF-16 spans', () => {
        const lines = [
            '', '  ', '# hi', '####### no', '>\uFEFFquote', '  - [x] task', '  2. ordered',
            '---', '```ts', '````rust', '```', '| a | b |', '| :-- | --: |', '|:--|--:| trailing',
            '| row | value |', '**bold** *italic* ~~strike~~ __bold__ _italic_',
            '\u{1f600} [text](https://example.com) `code` ![alt](image.png)', 'https://example.com', 'DATA:image/png,x',
        ];
        for (const line of lines) {
            for (const name of ['detectHeadingLevel', 'isBlockquote', 'isUnorderedListItem', 'isOrderedListItem', 'isHorizontalRule', 'isTaskListItem', 'isCodeFenceStart', 'isCodeFenceEnd', 'detectEmphasis', 'extractLinks', 'extractInlineCode', 'extractImages', 'parseTableRow', 'parseTableAlignments', 'isTableSeparator', 'isTableRow', 'isExternalImageUrl', 'isDataUrl'] as const) {
                expect(native[name](line), `${name}: ${line}`).toEqual(browserParser[name](line));
            }
            for (const inBlock of [false, true]) expect(native.detectLineType(line, inBlock)).toBe(browserParser.detectLineType(line, inBlock));
        }
        for (const separator of ['\n', '\r\n', '\r']) {
            const content = lines.join(separator) + separator + '```mermaid' + separator + 'graph TD' + separator + '```';
            expect(native.parseCodeBlocks(content)).toEqual(browserParser.parseCodeBlocks(content));
            expect(native.parseMermaidBlocks(content)).toEqual(browserParser.parseMermaidBlocks(content));
            expect(native.hasMermaidBlocks(content)).toBe(browserParser.hasMermaidBlocks(content));
            expect(native.parseTables(content)).toEqual(browserParser.parseTables(content));
        }
        for (let start = 0; start <= lines.length; start++) expect(native.parseTable(lines, start)).toEqual(browserParser.parseTable(lines, start));
        for (const start of [-1, 0.5, Number.NaN]) {
            expect(() => native.parseTable(lines, start)).toThrow();
            expect(() => browserParser.parseTable(lines, start)).toThrow();
        }
        for (const lang of ['TS', 'unknown', 'csharp', 'plaintext', 'mermaid']) expect(native.getLanguageDisplayName(lang)).toBe(browserParser.getLanguageDisplayName(lang));
    });

    it('generates browser-only editor contracts and defaults from Rust', () => {
        const bindings = fs.readFileSync(path.join(__dirname, '../src/native-bindings.ts'), 'utf8');
        const expected = renderSharedEditorTypes(bindings, native.loadNativeEditor().defaultAnchorMatchConfig());
        expect(fs.readFileSync(path.join(__dirname, '../src/generated-editor-types.ts'), 'utf8')).toBe(expected);
        expect(fs.readFileSync(path.join(__dirname, '../../coc-shared/src/editor/generated-types.ts'), 'utf8')).toBe(expected);
        expect(expected).not.toMatch(/\bimport\b/);
        expect(native.DEFAULT_ANCHOR_MATCH_CONFIG).toEqual(browserText.DEFAULT_ANCHOR_MATCH_CONFIG);
        expect(() => renderSharedEditorTypes('', {})).toThrow(/omitted shared editor type/);
    });
});
