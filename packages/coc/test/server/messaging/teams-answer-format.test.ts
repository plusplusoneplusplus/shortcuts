import { describe, expect, it } from 'vitest';
import { formatTeamsAnswerChunks, TEAMS_ANSWER_MAX_BYTES } from '@plusplusoneplusplus/coc-native';
import { formatTeamsOutbound } from '@plusplusoneplusplus/coc-native';

const size = (text: string) => Buffer.byteLength(text, 'utf8');

function content(parts: string[]): string {
    return parts.map(part => part.replace(/^<p><strong>Request [\w-]+ · Part \d+\/\d+<\/strong><\/p>/, '')).join('');
}

function visible(html: string): string {
    return html.replace(/<[^>]*>/g, '')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function expectValid(parts: string[], label: string): void {
    expect(parts.length).toBeGreaterThan(0);
    parts.forEach((part, index) => {
        expect(part.startsWith(`<p><strong>Request ${label} · Part ${index + 1}/${parts.length}</strong></p>`)).toBe(true);
        const outbound = formatTeamsOutbound(part, 'html');
        expect(size(outbound)).toBeLessThanOrEqual(TEAMS_ANSWER_MAX_BYTES);
        expect(outbound.match(/CoC · /g)).toHaveLength(1);
        expect(outbound).toMatch(/^<p>CoC · <strong>Request /);
        expect(part).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
        expect(part).not.toMatch(/&(?:amp|lt|gt|quot|#39)(?!;)/);
        const tags = outbound.match(/<\/?(?:p|strong|em|code|pre|a|br|table|thead|tbody|tr|th|td)\b[^>]*>/g) ?? [];
        const open: string[] = [];
        for (const tag of tags) {
            if (tag === '<br>') continue;
            const name = tag.match(/^<\/?(\w+)/)![1];
            if (tag.startsWith('</')) expect(open.pop()).toBe(name);
            else open.push(name);
        }
        expect(open).toEqual([]);
    });
}

describe('formatTeamsAnswerChunks', () => {
    it('reserves an exact byte budget for native reply markup without losing answer content', () => {
        const limit = TEAMS_ANSWER_MAX_BYTES - 1500;
        const answer = '&\u{1f600}'.repeat(10_000);
        const parts = formatTeamsAnswerChunks(answer, 'quoted', undefined, undefined, 'compact', limit);
        expect(parts.length).toBeGreaterThan(1);
        expectValid(parts, 'quoted');
        for (const part of parts) {
            expect(size(formatTeamsOutbound(part, 'html'))).toBeLessThanOrEqual(limit);
        }
        expect(visible(content(parts))).toBe(answer);
    });

    it.each([0, 511, 20_001, NaN, Infinity, 19_000.5])('rejects invalid byte budget %s', maxBytes => {
        expect(() => formatTeamsAnswerChunks('answer', 'invalid', undefined, undefined, 'compact', maxBytes))
            .toThrow(RangeError);
    });

    it('counts the complete UTF-8 attribution at the exact outbound byte boundary', () => {
        const header = '<p><strong>Request edge · Part 1/1</strong></p>';
        const overhead = size(formatTeamsOutbound(header + '<p></p>', 'html'));
        const answer = 'x'.repeat(TEAMS_ANSWER_MAX_BYTES - overhead);
        const parts = formatTeamsAnswerChunks(answer, 'edge');
        expect(parts).toHaveLength(1);
        expectValid(parts, 'edge');
        expect(size(formatTeamsOutbound(parts[0], 'html'))).toBe(TEAMS_ANSWER_MAX_BYTES);
        const overflowing = formatTeamsAnswerChunks(answer + 'x', 'edge');
        expect(overflowing).toHaveLength(2);
        expectValid(overflowing, 'edge');
        expect(visible(content(overflowing))).toBe(answer + 'x');
    });


    it('escapes hostile markup, labels, attributes, and unsafe link destinations', () => {
        const answer = '<script>alert("x")</script> & <img src=x onerror=bad()>\n' +
            '[click](javascript:alert(1)) [safe](https://example.org/"onclick="evil)';
        const html = content(formatTeamsAnswerChunks(answer, 'opaque-2'));
        expect(html).toContain('&lt;script&gt;');
        expect(html).toContain('&lt;img src=x onerror=bad()&gt;');
        expect(html).not.toContain('<script');
        expect(html).not.toContain('<img');
        expect(html).not.toContain('href="javascript:');
        expect(visible(html)).toContain('[click](javascript:alert(1))');
        expect(() => formatTeamsAnswerChunks('okay', '<img src=x>')).toThrow(TypeError);
        expect(() => formatTeamsAnswerChunks('okay', 'private prompt text')).toThrow(TypeError);
        expect(() => formatTeamsAnswerChunks('okay', '')).toThrow(TypeError);
    });

    it('splits large tables between rows and repeats the header in each independently valid part', () => {
        const rows = Array.from({ length: 220 }, (_, i) => `| row-${i} | ${'&👩‍💻'.repeat(24)} |`);
        const answer = '| Key | Value |\n|---|---|\n' + rows.join('\n');
        const parts = formatTeamsAnswerChunks(answer, 'large-table', 'Source context');
        expect(parts.length).toBeGreaterThan(1);
        expectValid(parts, 'large-table');
        for (const part of parts) {
            expect(part.match(/<table /g)).toHaveLength(1);
            expect(part).toContain('<th scope="col">Key</th><th scope="col">Value</th>');
        }
        expect([...parts.join('').matchAll(/<td>row-(\d+)<\/td>/g)].map(match => Number(match[1])))
            .toEqual(Array.from({ length: 220 }, (_, i) => i));
        expect(parts).toEqual(formatTeamsAnswerChunks(answer, 'large-table', 'Source context'));
    });

    it('preserves oversized cells as labeled text without losing surrounding table rows', () => {
        const value = '&👩‍💻'.repeat(4000);
        const answer = `| Key | Value |\n|---|---|\n| before | first |\n| huge | ${value} |\n| after | last |`;
        const parts = formatTeamsAnswerChunks(answer, 'huge-cell');
        expectValid(parts, 'huge-cell');
        const html = content(parts);
        expect(html).toContain('<tr><td>before</td><td>first</td></tr>');
        expect(html).toContain('<tr><td>after</td><td>last</td></tr>');
        expect(visible(html)).toContain(`Key: huge\nValue: ${value}`);
        expect(html.indexOf('before')).toBeLessThan(html.indexOf('Key: huge'));
        expect(html.indexOf('Key: huge')).toBeLessThan(html.indexOf('after'));
    });

    it('splits a long unbroken grapheme stream after escaping, without corrupting its order', () => {
        const sequence = '👩‍💻e\u0301<&\\"\'';
        const answer = sequence.repeat(3200);
        const parts = formatTeamsAnswerChunks(answer, 'r8');
        expect(parts.length).toBeGreaterThan(2);
        expectValid(parts, 'r8');
        expect(visible(content(parts))).toBe(answer);
        const boundaries = new Set(Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(answer),
            ({ index }) => index));
        boundaries.add(answer.length);
        let offset = 0;
        for (const part of parts) {
            offset += visible(content([part])).length;
            expect(boundaries.has(offset)).toBe(true);
        }
    });

    it('keeps long fenced code and Windows backslashes, including the very last bytes', () => {
        const code = ('C:\\project\\x <tag> & 👨‍👩‍👦\n').repeat(1600) + 'last\\line';
        const parts = formatTeamsAnswerChunks(`\`\`\`txt\n${code}\n\`\`\``, 'r9');
        expectValid(parts, 'r9');
        expect(parts.length).toBeGreaterThan(1);
        expect(visible(content(parts))).toBe(code);
        for (const part of parts.slice(0, -1)) {
            expect(visible(content([part])).endsWith('\n')).toBe(true);
        }
        expect(parts.at(-1)).toContain('last\\line');
    });

    it('reserves room for numbering at a digit rollover', () => {
        const answer = Array.from({ length: 11 }, (_, i) => `row${i}:${'&'.repeat(3900)}`).join('\n');
        const parts = formatTeamsAnswerChunks(answer, 'r10');
        expectValid(parts, 'r10');
        expect(parts.length).toBeGreaterThanOrEqual(11);
        expect(visible(content(parts))).toBe(answer.replace(/\n/g, ''));
    });

});
