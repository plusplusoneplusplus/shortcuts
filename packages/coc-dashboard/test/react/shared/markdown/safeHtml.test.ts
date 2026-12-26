import { describe, it, expect } from 'vitest';
import { sanitizeHtmlFragment } from '../../../../src/shared/markdown/safeHtml';

describe('sanitizeHtmlFragment', () => {
    it('rebuilds allowed tags with only allowed attributes', () => {
        expect(sanitizeHtmlFragment('<p align="center" class="x" style="color:red" onclick="a()">Hi</p>'))
            .toBe('<p align="center">Hi</p>');
    });

    it('keeps single inline tags as marked hands them over', () => {
        expect(sanitizeHtmlFragment('<em>')).toBe('<em>');
        expect(sanitizeHtmlFragment('</em>')).toBe('</em>');
        expect(sanitizeHtmlFragment('<br/>')).toBe('<br>');
    });

    it('drops unknown tags but keeps their text, and drops script-like elements with their content', () => {
        expect(sanitizeHtmlFragment('<marquee>wow</marquee>')).toBe('wow');
        expect(sanitizeHtmlFragment('a<script>alert(1)</script>b<style>p{}</style>c<iframe src="x"></iframe>d')).toBe('abcd');
        expect(sanitizeHtmlFragment('<svg onload="x()"><circle/></svg>ok')).toBe('ok');
        expect(sanitizeHtmlFragment('<!-- note -->kept')).toBe('kept');
    });

    it('allows only safe link targets and opens web links in a new tab', () => {
        expect(sanitizeHtmlFragment('<a href="javascript:alert(1)">x</a>')).toBe('<a>x</a>');
        expect(sanitizeHtmlFragment('<a href="java&#x09;script:alert(1)">x</a>')).toBe('<a>x</a>');
        expect(sanitizeHtmlFragment('<a href="data:text/html,x">x</a>')).toBe('<a>x</a>');
        expect(sanitizeHtmlFragment('<a href="docs/guide.md">x</a>')).toBe('<a href="docs/guide.md">x</a>');
        expect(sanitizeHtmlFragment('<a href="#usage">x</a>')).toBe('<a href="#usage">x</a>');
        expect(sanitizeHtmlFragment('<a href="https://e.com/?a=1&amp;b=2">x</a>'))
            .toBe('<a href="https://e.com/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">x</a>');
    });

    it('loads web and data images directly and relative ones through the resolver', () => {
        const resolve = (src: string) => `/img?path=${encodeURIComponent(src)}`;
        expect(sanitizeHtmlFragment('<img src="https://e.com/a.png" alt="a">', resolve))
            .toBe('<img src="https://e.com/a.png" alt="a" loading="lazy">');
        expect(sanitizeHtmlFragment('<img src="docs/a b.png" width="120" height="auto">', resolve))
            .toBe('<img src="/img?path=docs%2Fa%20b.png" width="120" loading="lazy">');
        expect(sanitizeHtmlFragment('<img src="file:///etc/x.png" alt="x">', resolve)).toBe('x');
        expect(sanitizeHtmlFragment('<img src="//evil.example/x.png">', resolve)).toBe('');
        expect(sanitizeHtmlFragment('<source srcset="a.png 1x, https://e.com/b.png 2x">', resolve))
            .toBe('<source srcset="/img?path=a.png 1x, https://e.com/b.png 2x">');
    });

    it('lets a URL policy replace the built-in URL checks', () => {
        const urlPolicy = (url: string, kind: 'href' | 'src') => {
            const trimmed = url.trim();
            if (kind === 'href' && /^mailto:/i.test(trimmed)) return null;
            return /^(?:https:\/\/|\/)/.test(trimmed) ? trimmed : '#';
        };
        expect(sanitizeHtmlFragment('<a href="https://e.com">x</a>', { urlPolicy }))
            .toBe('<a href="https://e.com" target="_blank" rel="noopener noreferrer">x</a>');
        expect(sanitizeHtmlFragment('<a href="//cdn.e.com/x">x</a>', { urlPolicy })).toBe('<a href="//cdn.e.com/x">x</a>');
        expect(sanitizeHtmlFragment('<a href="java&#x09;script:x()">x</a>', { urlPolicy })).toBe('<a href="#">x</a>');
        expect(sanitizeHtmlFragment('<a href="&#109;ailto:a@b.c">m</a>', { urlPolicy })).toBe('<a>m</a>');
        expect(sanitizeHtmlFragment('<img src="/a.png" alt="a">', { urlPolicy, resolveImage: () => '/never' }))
            .toBe('<img src="/a.png" alt="a" loading="lazy">');
        expect(sanitizeHtmlFragment('<img src="data:image/png;base64,AA" alt="d">', { urlPolicy }))
            .toBe('<img src="#" alt="d" loading="lazy">');
        expect(sanitizeHtmlFragment('<source srcset="javascript:x 1x, https://e.com/b.png 2x">', { urlPolicy }))
            .toBe('<source srcset="https://e.com/b.png 2x">');
    });

    it('reads numeric references like a browser instead of throwing', () => {
        expect(sanitizeHtmlFragment('<a href="&#x110000;">x</a>')).toBe('<a href="\uFFFD">x</a>');
        expect(sanitizeHtmlFragment('<p title="&#99999999;">x</p>')).toBe('<p title="\uFFFD">x</p>');
        expect(sanitizeHtmlFragment('<img alt="&#xFFFFFFFFFF;" src="https://a/b">'))
            .toBe('<img alt="\uFFFD" src="https://a/b" loading="lazy">');
        expect(sanitizeHtmlFragment('<p title="a&#0;b&#x0;c&#00000;">x</p>')).toBe('<p title="a\uFFFDb\uFFFDc\uFFFD">x</p>');
        expect(sanitizeHtmlFragment('<p title="&#xD800;&#55296;&#xDFFF;&#57343;">x</p>')).toBe('<p title="\uFFFD\uFFFD\uFFFD\uFFFD">x</p>');
        expect(sanitizeHtmlFragment('<p title="&#x1F600;&#65;&#x10FFFF;&#xD7FF;&#xE000;">x</p>'))
            .toBe('<p title="\u{1F600}A\u{10FFFF}\uD7FF\uE000">x</p>');
    });

    it('stops an unfinished tag at the next <', () => {
        expect(sanitizeHtmlFragment('<div <a <b>x</b>')).toBe('&lt;div &lt;a <b>x</b>');
        expect(sanitizeHtmlFragment('<a b=<i>x</i>')).toBe('&lt;a b=<i>x</i>');
        expect(sanitizeHtmlFragment('<p title="a<b>c">x</p>')).toBe('<p title="a&lt;b&gt;c">x</p>');
    });

    it('escapes stray markup characters in text but keeps entities', () => {
        expect(sanitizeHtmlFragment('1 < 2 &amp; 3 > 2 & &copy;')).toBe('1 &lt; 2 &amp; 3 &gt; 2 &amp; &copy;');
    });

    it('cannot break out of an attribute value', () => {
        const out = sanitizeHtmlFragment('<img src="a.png&quot; onerror=&quot;x()" alt="&quot;><script>">', s => s);
        const host = document.createElement('div');
        host.innerHTML = out;
        const img = host.querySelector('img');
        expect(img?.getAttributeNames().sort()).toEqual(['alt', 'loading', 'src']);
        expect(img?.getAttribute('src')).toBe('a.png" onerror="x()');
        expect(host.querySelector('script')).toBeNull();
    });
});
