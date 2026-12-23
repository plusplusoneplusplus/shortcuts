import { describe, expect, it } from 'vitest';
import { escapeTeamsMarkdown, formatTeamsOutbound, teamsCodeSpan } from '@plusplusoneplusplus/coc-native';

describe('formatTeamsOutbound', () => {
    it('renders safe GFM tables with aligned headers, escaped pipes, and inline formatting', () => {
        const html = formatTeamsOutbound(
            '| **Name** | Value | Link |\n|:---|:---:|---:|\n' +
            '| A\\|B | `<tag>` & <img src=x> | [docs](https://example.org/?a=1&b=2) |\n' +
            '| C | *text* | [unsafe](javascript:bad) |',
            'markdown',
        );
        expect(html).toContain('<p>CoC · AI-generated response</p><table border="1" cellpadding="6" cellspacing="0">');
        expect(html).toContain('<th scope="col" align="left"><strong>Name</strong></th>');
        expect(html).toContain('<th scope="col" align="center">Value</th>');
        expect(html).toContain('<th scope="col" align="right">Link</th>');
        expect(html).toContain('<td align="left">A|B</td>');
        expect(html).toContain('<code>&lt;tag&gt;</code> &amp; &lt;img src=x&gt;');
        expect(html).toContain('<a href="https://example.org/?a=1&amp;b=2">docs</a>');
        expect(html).toContain('<td align="center"><em>text</em></td>');
        expect(html).not.toMatch(/<img|href="javascript:/);
        expect(html).not.toContain('|:---');
        expect(html.match(/CoC · /g)).toHaveLength(1);
    });

    it('renders header-only tables and normalizes missing cells', () => {
        const headerOnly = formatTeamsOutbound('| A | B |\n|---|---|', 'markdown');
        expect(headerOnly).toContain('<th scope="col">A</th><th scope="col">B</th>');
        expect(headerOnly).toContain('<tbody></tbody></table>');
        const missing = formatTeamsOutbound('| A | B |\n|---|---|\n| one |', 'markdown');
        expect(missing).toContain('<tr><td>one</td><td></td></tr>');
    });

    it('escapes hostile names, paths, inline HTML, and attribute contents', () => {
        const html = formatTeamsOutbound(
            '**Agents / Repos** (1):\n1. **<img src=x onerror=alert(1)>** — ' +
            '`C:\\<script>alert(1)</script>`\n' +
            '[docs](https://example.org/?q="bad"&x=1) <svg onload=alert(1)>',
            'markdown',
        );
        expect(html).toContain('<strong>&lt;img src=x onerror=alert(1)&gt;</strong>');
        expect(html).toContain('<code>C:\\&lt;script&gt;alert(1)&lt;/script&gt;</code>');
        expect(html).toContain('<a href="https://example.org/?q=&quot;bad&quot;&amp;x=1">docs</a>');
        expect(html).toContain('&lt;svg onload=alert(1)&gt;');
        expect(html).not.toMatch(/<(?:img|script|svg)\b/i);
    });

    it('preserves backticks inside paths and neutralizes Markdown inside repository names', () => {
        const name = '**[click](javascript:alert(1))';
        const path = '`C:\\repo\\`danger`';
        const html = formatTeamsOutbound(
            `1. **${escapeTeamsMarkdown(name)}** — ${teamsCodeSpan(path)}`,
            'markdown',
        );
        expect(html).toContain('<strong>**[click](javascript:alert(1))</strong>');
        expect(html).toContain('<code>`C:\\repo\\`danger`</code>');
        expect(html).not.toContain('<a ');
    });

    it.each([
        '[unsafe](javascript:alert(1))',
        '[unsafe](data:text/html,hi)',
        '[unsafe](file:///secret)',
        '[unsafe](//example.org/path)',
        '[unsafe](https://safe.invalid/" onclick="alert(1))',
    ])('never emits an unsafe link for %s', markdown => {
        const html = formatTeamsOutbound(markdown, 'markdown');
        expect(html).not.toMatch(/href="(?:javascript:|data:|file:|\/\/)/i);
        expect(html).not.toMatch(/<[^>]*\sonclick=/);
    });

});
