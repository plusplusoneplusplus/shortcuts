/**
 * Tests for IndentExtension constants, attribute parsing and rendering.
 */

import { describe, it, expect } from 'vitest';
import {
    MAX_INDENT,
    INDENT_TYPES,
    TEXT_INDENT_TYPES,
    EMBED_INDENT_TYPES,
    clampIndent,
    parseIndentAttr,
    renderIndentAttr,
    createIndentAttribute,
} from '@plusplusoneplusplus/tiptap-kit/indent';

describe('IndentExtension constants', () => {
    it('MAX_INDENT is 8', () => {
        expect(MAX_INDENT).toBe(8);
    });

    it('INDENT_TYPES includes paragraph and heading', () => {
        expect(INDENT_TYPES).toContain('paragraph');
        expect(INDENT_TYPES).toContain('heading');
    });

    it('INDENT_TYPES also includes the five block-level visual embeds', () => {
        expect(TEXT_INDENT_TYPES).toEqual(['paragraph', 'heading']);
        expect(EMBED_INDENT_TYPES).toEqual([
            'image', 'pdfBlock', 'mapBlock', 'mermaidBlock', 'mathDisplay',
        ]);
        for (const t of EMBED_INDENT_TYPES) expect(INDENT_TYPES).toContain(t);
        // Inline math is not a block and must not be indentable.
        expect(INDENT_TYPES).not.toContain('mathInline');
    });
});

describe('shared indent helpers (safety policy)', () => {
    it('clampIndent clamps to [0, MAX_INDENT]', () => {
        expect(clampIndent(-5)).toBe(0);
        expect(clampIndent(0)).toBe(0);
        expect(clampIndent(3)).toBe(3);
        expect(clampIndent(MAX_INDENT)).toBe(MAX_INDENT);
        expect(clampIndent(MAX_INDENT + 10)).toBe(MAX_INDENT);
    });

    function elWith(value: string | null): HTMLElement {
        const el = document.createElement('div');
        if (value !== null) el.setAttribute('data-indent', value);
        return el;
    }

    it('parseIndentAttr: absent/invalid → 0, negative → 0, over-max → clamped', () => {
        expect(parseIndentAttr(elWith(null))).toBe(0);
        expect(parseIndentAttr(elWith(''))).toBe(0);
        expect(parseIndentAttr(elWith('not-a-number'))).toBe(0);
        expect(parseIndentAttr(elWith('-3'))).toBe(0);
        expect(parseIndentAttr(elWith('2'))).toBe(2);
        expect(parseIndentAttr(elWith('99'))).toBe(MAX_INDENT);
    });

    it('renderIndentAttr: omits data-indent at level 0, emits it otherwise', () => {
        expect(renderIndentAttr(0)).toEqual({});
        expect(renderIndentAttr(null)).toEqual({});
        expect(renderIndentAttr(undefined)).toEqual({});
        expect(renderIndentAttr(1)).toEqual({ 'data-indent': '1' });
        expect(renderIndentAttr(8)).toEqual({ 'data-indent': '8' });
    });

    it('createIndentAttribute wires the shared parse/render with default 0', () => {
        const attr = createIndentAttribute();
        expect(attr.default).toBe(0);
        expect(attr.renderHTML({ indent: 0 })).toEqual({});
        expect(attr.renderHTML({ indent: 4 })).toEqual({ 'data-indent': '4' });
        expect(attr.parseHTML(elWith('4'))).toBe(4);
    });
});
