import { describe, expect, it } from 'vitest';
import { escapeInlineScript } from '../../src/server/spa/html-template';

describe('escapeInlineScript', () => {
    it('escapes HTML comment openers and script tags so the parser cannot swallow </script>', () => {
        const js = 'var a=/<!--/;var b="<script>";var c=`</SCRIPT`;';
        const out = escapeInlineScript(js);
        expect(out).not.toMatch(/<!--/);
        expect(out).not.toMatch(/<\/?script/i);
    });

    it('keeps the same runtime values in strings, templates and regexes', () => {
        const js = 'return [/<!--/.test("<!--"), "<script src=x>", `<!-- ${1} -->`, /<script\\b/i.source];';
        const after = new Function(escapeInlineScript(js))();
        expect(after[0]).toBe(true);
        expect(after[1]).toBe('<script src=x>');
        expect(after[2]).toBe('<!-- 1 -->');
        expect(new RegExp(after[3], 'i').test('<SCRIPT ')).toBe(true);
    });

    it('leaves already-escaped closing tags alone', () => {
        expect(escapeInlineScript('"<\\/script>"')).toBe('"<\\/script>"');
    });
});
