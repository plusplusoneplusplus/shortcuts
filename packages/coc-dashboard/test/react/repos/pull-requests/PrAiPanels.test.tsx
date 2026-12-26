/**
 * Coverage for the small presentational sub-panels on the redesigned PR review page.
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { PrDescription, PrReviewSummaryPanel } from '../../../../src/react/features/pull-requests/PrReviewSummaryPanel';
import { ALLOWED_TAGS } from '../../../../src/shared/markdown/safeHtml';
import { PrAiGroupedThreads } from '../../../../src/react/features/pull-requests/PrAiGroupedThreads';
import { PrCommitTable } from '../../../../src/react/features/pull-requests/PrCommitTable';
import {
    PrChecksTable,
    PrMergeReadiness,
} from '../../../../src/react/features/pull-requests/PrChecksAndReadiness';
import { PrFilesPanel } from '../../../../src/react/features/pull-requests/PrFilesPanel';
import { PrConversationPanel } from '../../../../src/react/features/pull-requests/PrConversationPanel';
import { buildPrReviewSummary } from '../../../../src/react/features/pull-requests/pr-detail-summary';
import {
    buildCheckRowsFromChecks,
    buildMergeReadinessFromData,
    buildThreadGroupsFromThreads,
    buildTimelineFromRealData,
} from '../../../../src/react/features/pull-requests/pr-derived-data';
import { parseDiffFileList } from '../../../../src/react/features/git/diff';
import type {
    CommentThread,
    PullRequest,
    PullRequestCheck,
    PullRequestCommit,
    Reviewer,
} from '../../../../src/react/features/pull-requests/pr-utils';

const samplePr: PullRequest = {
    id: 4289,
    number: 4289,
    title: 'feat(stream): add JSONL backpressure to ingestion worker',
    sourceBranch: 'morgan:jsonl-streaming',
    targetBranch: 'main',
    status: 'open',
    createdAt: '2026-04-01T10:00:00Z',
    updatedAt: '2026-04-02T12:30:00Z',
    description: 'Switches the ingestion worker to a streaming JSONL pipeline.',
};

const sampleThreads: CommentThread[] = [
    {
        id: 'thread-1',
        status: 'active',
        comments: [{
            id: 'comment-1',
            author: { displayName: 'Reviewer One' },
            body: 'Please handle the null stream case.',
        }],
        threadContext: { filePath: 'src/stream.ts', line: 42 },
    },
];

const sampleCommits: PullRequestCommit[] = [
    {
        id: 'abcdef1234567890',
        shortId: 'abcdef1',
        message: 'Fix retry handling',
        subject: 'Fix retry handling',
        author: { displayName: 'Contributor One' },
    },
];

const sampleChecks: PullRequestCheck[] = [
    { id: 'build', name: 'build', status: 'success', source: 'check', durationMs: 60_000 },
    { id: 'lint', name: 'lint', status: 'success', source: 'check', durationMs: 30_000 },
];

const sampleReviewers: Reviewer[] = [
    { identity: { displayName: 'Approving Reviewer' }, vote: 'approved', isRequired: true },
];

function fileRows() {
    return Array.from(screen.getByRole('complementary', { name: 'Changed files' }).querySelectorAll<HTMLElement>('[data-file-path]'));
}

describe('PrReviewSummaryPanel', () => {
    it('renders deterministic finding facts', () => {
        const summary = buildPrReviewSummary({
            pr: samplePr,
            diffStats: { additions: 240, deletions: 60, changedFiles: 6 },
            checks: [{
                id: 'lint',
                name: 'lint',
                status: 'failure',
                source: 'check',
                description: 'eslint failed',
            }],
            reviewers: [{ identity: { displayName: 'Reviewer' }, vote: 'approved' }],
            threads: [{
                id: 'thread-1',
                status: 'active',
                comments: [{ id: 'c1', body: 'Please handle the null stream case.' }],
                threadContext: { filePath: 'src/stream.ts', line: 42 },
            }],
        });

        render(<PrReviewSummaryPanel summary={summary} />);
        expect(screen.getByTestId('pr-review-summary')).toBeInTheDocument();
        expect(screen.getByTestId('pr-review-summary-copy').textContent?.trim()).toBe(samplePr.description);
        expect(screen.queryByTestId('pr-review-metrics')).not.toBeInTheDocument();
        expect(screen.getByTestId('pr-review-findings').textContent).toContain('lint: eslint failed');
        expect(screen.getByTestId('pr-review-findings').textContent).toContain('src/stream.ts:42');
    });

    it('renders markdown summary as HTML', () => {
        const mdDescription = '## Summary\n- **Bold** item\n- [Link](https://example.com)\n\n`inline code` and regular text.';
        const summary = buildPrReviewSummary({
            pr: { ...samplePr, description: mdDescription },
            diffStats: { additions: 10, deletions: 2, changedFiles: 1 },
            checks: [],
            reviewers: [],
            threads: [],
        });

        render(<PrReviewSummaryPanel summary={summary} />);
        const el = screen.getByTestId('pr-review-summary-copy');
        expect(el.innerHTML).toContain('<h2');
        expect(el.innerHTML).toContain('<strong>Bold</strong>');
        expect(el.innerHTML).toContain('<a href="https://example.com"');
        expect(el.innerHTML).toContain('target="_blank"');
        expect(el.innerHTML).toContain('<code>inline code</code>');
        expect(el.querySelector('ul')).not.toBeNull();
    });

    it('does not run raw HTML or script links from a PR description', () => {
        const summary = buildPrReviewSummary({
            pr: { ...samplePr, description: '<img src=x onerror="alert(1)">\n\n[click](javascript:alert(1))' },
            diffStats: { additions: 1, deletions: 0, changedFiles: 1 },
            checks: [],
            reviewers: [],
            threads: [],
        });

        render(<PrReviewSummaryPanel summary={summary} />);
        const el = screen.getByTestId('pr-review-summary-copy');
        expect(el.querySelector('img')?.getAttribute('src')).toBe('#'); // as ![](x) would
        expect(el.innerHTML).not.toContain('onerror');
        expect(el.textContent).not.toContain('<img');
        expect(el.querySelector('a')?.getAttribute('href')).toBe('#');
    });
});

describe('PrDescription HTML', () => {
    function renderDescription(description: string): HTMLElement {
        render(<PrDescription description={description} />);
        return screen.getByTestId('pr-review-summary-copy');
    }

    /** Nothing in the output can run code, style the page or send a form. */
    function expectInert(el: HTMLElement): void {
        expect(el.querySelector('script, style, iframe, frame, frameset, object, embed, form, input, button, textarea, select, svg, link, meta, base')).toBeNull();
        for (const node of Array.from(el.querySelectorAll('*'))) {
            for (const name of node.getAttributeNames()) {
                expect(name.startsWith('on'), `${node.tagName} ${name}`).toBe(false);
                expect(['style', 'class', 'id', 'action', 'formaction', 'srcdoc'].includes(name), `${node.tagName} ${name}`).toBe(false);
            }
        }
        for (const a of Array.from(el.querySelectorAll('a'))) {
            const href = a.getAttribute('href');
            if (href !== null) expect(href).toMatch(/^(?:https?:\/\/|#)/);
            if (href && /^https?:/.test(href)) {
                expect(a.getAttribute('target')).toBe('_blank');
                expect(a.getAttribute('rel')).toBe('noopener noreferrer');
            }
        }
        for (const img of Array.from(el.querySelectorAll('img'))) {
            expect(img.getAttribute('src')).toMatch(/^(?:https?:\/\/|#)/);
        }
    }

    it('hides a leading HTML comment', () => {
        const el = renderDescription('<!-- Describe your change. Do not delete this line. -->\n## What\n\nFixes the stream.');
        expect(el.textContent).not.toContain('Describe your change');
        expect(el.textContent).not.toContain('<!--');
        expect(el.querySelector('h2')?.textContent).toBe('What');
        expect(el.firstElementChild?.tagName).toBe('H2');
    });

    it('folds nested details with an HTML list of links, as in a Dependabot description', () => {
        const el = renderDescription([
            'Bumps [lib](https://github.com/o/lib) from 1.0.0 to 1.2.0.',
            '<details>',
            '<summary>Release notes</summary>',
            '<p><em>Sourced from <a href="https://github.com/o/lib/releases">lib\'s releases</a>.</em></p>',
            '<details>',
            '<summary>Commits</summary>',
            '<ul>',
            '<li><a href="https://github.com/o/lib/commit/abc"><code>abc</code></a> Fix <a href="https://github.com/o/lib/pull/1">#1</a></li>',
            '<li>Second</li>',
            '</ul>',
            '</details>',
            '<h2>v1.2.0</h2>',
            '</details>',
            '',
            '- [Markdown link](https://example.com/md)',
        ].join('\n'));
        expect(el.textContent).not.toMatch(/<\/?(?:details|summary|li|a|h2|ul)\b/);
        const outer = el.querySelector(':scope > details');
        expect(outer?.querySelector(':scope > summary')?.textContent).toBe('Release notes');
        expect(outer?.querySelector(':scope > h2')?.textContent).toBe('v1.2.0');
        const inner = outer?.querySelector(':scope > details');
        expect(inner?.querySelector(':scope > summary')?.textContent).toBe('Commits');
        expect(Array.from(inner?.querySelectorAll('li') ?? []).map(li => li.textContent)).toEqual(['abc Fix #1', 'Second']);
        const pull = Array.from(el.querySelectorAll('a')).find(a => a.textContent === '#1');
        expect(pull?.getAttribute('href')).toBe('https://github.com/o/lib/pull/1');
        expect(el.querySelector('a[href="https://example.com/md"]')).not.toBeNull();
        expectInert(el);
    });

    it('keeps an unclosed tag inside the description', () => {
        const page = document.createElement('main');
        document.body.appendChild(page);
        render(<><PrDescription description={'<details>\n<summary>Open</summary>\n\nText <b>bold\n\n<div>never closed'} /><p data-testid="after">after</p></>, { container: page });
        const el = screen.getByTestId('pr-review-summary-copy');
        expect(el.querySelector('details summary')?.textContent).toBe('Open');
        expect(el.textContent).toContain('never closed');
        expect(screen.getByTestId('after').parentElement).toBe(page);
        expect(el.contains(screen.getByTestId('after'))).toBe(false);
        page.remove();
    });

    it('drops stray closing tags without touching the page around it', () => {
        const page = document.createElement('main');
        document.body.appendChild(page);
        render(<><PrDescription description={'one</div></div></details> two'} /><p data-testid="after">after</p></>, { container: page });
        const el = screen.getByTestId('pr-review-summary-copy');
        expect(el.textContent).toContain('one');
        expect(el.textContent).toContain('two');
        expect(screen.getByTestId('after').parentElement).toBe(page);
        page.remove();
    });

    it('neutralizes script, data and vbscript links written as HTML, in any case and with entities', () => {
        const hrefs = [
            'javascript:alert(1)',
            'JaVaScRiPt:alert(1)',
            ' javascript:alert(1)',
            '&#106;avascript:alert(1)',
            '&#x6A;&#x61;vascript&#x3A;alert(1)',
            'java&#x09;script:alert(1)',
            'java&#10;script:alert(1)',
            'javascript&colon;alert(1)',
            'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
            'DATA:text/html,<script>alert(1)</script>',
            '&#100;ata:text/html,x',
            'vbscript:msgbox(1)',
            'VbScRiPt:msgbox(1)',
            '&#118;bscript:msgbox(1)',
        ];
        const el = renderDescription(hrefs.map((href, i) => `<p><a href="${href}">bad${i}</a></p>`).join('\n')
            + '\n\nInline <A HREF="JAVASCRIPT:alert(1)">inline</A> link.');
        const anchors = Array.from(el.querySelectorAll('a'));
        expect(anchors).toHaveLength(hrefs.length + 1);
        for (const a of anchors) expect(a.getAttribute('href'), a.textContent ?? '').toBe('#');
        expect(el.textContent).toContain('bad0');
        expect(el.textContent).toContain('inline');
        expectInert(el);
    });

    it('opens web links in a new tab and shows mailto links as text, like Markdown links', () => {
        const el = renderDescription('<a href="https://example.com/a">web</a> <a href="MAILTO:a@b.c">mail</a> '
            + '<a href="&#109;ailto:a@b.c">mail2</a> <a href="#usage">anchor</a>\n\n[md mail](mailto:a@b.c)');
        const web = el.querySelector('a[href="https://example.com/a"]');
        expect(web?.getAttribute('target')).toBe('_blank');
        expect(web?.getAttribute('rel')).toBe('noopener noreferrer');
        expect(Array.from(el.querySelectorAll('a')).filter(a => /^mailto:/i.test(a.getAttribute('href') ?? ''))).toEqual([]);
        expect(el.textContent).toContain('mail');
        expect(el.textContent).toContain('mail2');
        expect(el.textContent).toContain('md mail');
        expect(el.querySelector('a[href="#usage"]')).not.toBeNull();
        expectInert(el);
    });

    it('drops scripts, event handlers, styles, forms and frames written as HTML', () => {
        const el = renderDescription([
            '<SCRIPT>alert(1)</SCRIPT>',
            '<p onclick="alert(1)" OnMouseOver="alert(2)" style="position:fixed" class="x" id="y">para</p>',
            '<style>body{display:none}</style>',
            '<form action="https://evil.example"><input name="q"><button formaction="javascript:alert(1)">Go</button></form>',
            '<iframe src="https://evil.example"></iframe><frameset><frame src="x"></frameset>',
            '<img src="https://example.com/a.png" onerror="alert(1)" style="width:9999px" alt="ok">',
            '<svg onload="alert(1)"><circle/></svg><object data="x"></object><embed src="x">',
            '',
            'Inline <script>alert(3)</script> and <span onclick="alert(4)">span</span>.',
        ].join('\n'));
        expect(el.textContent).not.toContain('alert');
        expect(el.textContent).not.toContain('display:none');
        expect(el.textContent).toContain('para');
        expect(el.textContent).toContain('Go');
        expect(el.textContent).toContain('span');
        expect(el.querySelector('img')?.getAttribute('src')).toBe('https://example.com/a.png');
        expectInert(el);
    });

    it('keeps picture sources only when the Markdown rule leaves their URL as is', () => {
        const el = renderDescription('<picture><source srcset="data:image/png;base64,AAAA 1x"><source srcset="./dark.png 1x, javascript:x 2x">'
            + '<img src="https://example.com/p.png" alt="pic"></picture>');
        expect(Array.from(el.querySelectorAll('source')).map(source => source.getAttribute('srcset'))).toEqual(['./dark.png 1x']);
        expect(el.querySelector('img')?.getAttribute('src')).toBe('https://example.com/p.png');
    });
});

describe('PrDescription HTML and Markdown parity', () => {
    function descriptionOf(description: string): Element {
        const { container } = render(<PrDescription description={description} />);
        return container.querySelector('[data-testid="pr-review-summary-copy"]')!;
    }

    /** What a reader gets from a link: where it goes and how it opens, or plain text. */
    function linkOutcome(description: string) {
        const el = descriptionOf(description);
        const a = el.querySelector('a[href]');
        if (!a) return { text: el.textContent?.trim() };
        return { href: a.getAttribute('href'), target: a.getAttribute('target'), rel: a.getAttribute('rel'), text: a.textContent };
    }

    /** Every attribute of the one image, so anything that changes how it loads would show. */
    function imageOutcome(description: string) {
        const el = descriptionOf(description);
        expect(el.querySelectorAll('img')).toHaveLength(1);
        const img = el.querySelector('img')!;
        return Object.fromEntries(img.getAttributeNames().map(name => [name, img.getAttribute(name)]));
    }

    const NEW_TAB = { target: '_blank', rel: 'noopener noreferrer' };
    const SAME_TAB = { target: null, rel: null };
    const LINKS: Array<[string, Record<string, string | null>]> = [
        ['https://example.com/a?b=1', { href: 'https://example.com/a?b=1', ...NEW_TAB }],
        ['HTTPS://EXAMPLE.COM/A', { href: 'HTTPS://EXAMPLE.COM/A', ...NEW_TAB }],
        ['//cdn.example/x', { href: '//cdn.example/x', ...SAME_TAB }],
        ['/\\cdn.example/x', { href: '/\\cdn.example/x', ...SAME_TAB }],
        ['/abs/path', { href: '/abs/path', ...SAME_TAB }],
        ['./rel.md', { href: './rel.md', ...SAME_TAB }],
        ['../up.md', { href: '../up.md', ...SAME_TAB }],
        ['#usage', { href: '#usage', ...SAME_TAB }],
        ['docs/rel.md', { href: '#', ...SAME_TAB }],
        ['mailto:a@b.c', {}],
        ['MaIlTo:a@b.c', {}],
        ['javascript:alert(1)', { href: '#', ...SAME_TAB }],
        ['JaVaScRiPt:alert(1)', { href: '#', ...SAME_TAB }],
        ['&#106;avascript:alert(1)', { href: '#', ...SAME_TAB }],
        ['&#x6A;&#x61;vascript&#x3A;alert(1)', { href: '#', ...SAME_TAB }],
        ['java&#x09;script:alert(1)', { href: '#', ...SAME_TAB }],
        ['javascript&colon;alert(1)', { href: '#', ...SAME_TAB }],
        ['data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==', { href: '#', ...SAME_TAB }],
        ['DaTa:text/html,x', { href: '#', ...SAME_TAB }],
        ['&#100;ata:text/html,x', { href: '#', ...SAME_TAB }],
        ['vbscript:msgbox(1)', { href: '#', ...SAME_TAB }],
        ['VbScRiPt:msgbox(1)', { href: '#', ...SAME_TAB }],
        ['&#x76;bscript:msgbox(1)', { href: '#', ...SAME_TAB }],
    ];

    it.each(LINKS)('ends <a href="%s"> like the Markdown link', (url, expected) => {
        const markdown = linkOutcome(`[go](${url})`);
        const html = linkOutcome(`<a href="${url}">go</a>`);
        const upper = linkOutcome(`<A HREF="${url}">go</A>`);
        expect(markdown).toEqual(expected.href === undefined ? { text: 'go' } : { ...expected, text: 'go' });
        expect(html).toEqual(markdown);
        expect(upper).toEqual(markdown);
    });

    const IMAGES: Array<[string, string]> = [
        ['https://example.com/a.png', 'https://example.com/a.png'],
        ['HTTPS://EXAMPLE.COM/A.PNG', 'HTTPS://EXAMPLE.COM/A.PNG'],
        ['//cdn.example/a.png', '//cdn.example/a.png'],
        ['/abs/a.png', '/abs/a.png'],
        ['./rel/a.png', './rel/a.png'],
        ['../up/a.png', '../up/a.png'],
        ['docs/a.png', '#'],
        ['data:image/png;base64,AAAA', '#'],
        ['DaTa:image/png;base64,AAAA', '#'],
        ['&#100;ata:image/png;base64,AAAA', '#'],
        ['javascript:alert(1)', '#'],
        ['JaVaScRiPt:alert(1)', '#'],
        ['&#x6A;avascript&#58;alert(1)', '#'],
        ['vbscript:msgbox(1)', '#'],
        ['VBSCRIPT:msgbox(1)', '#'],
    ];

    it.each(IMAGES)('ends <img src="%s"> like the Markdown image', (url, src) => {
        const markdown = imageOutcome(`![pic](${url})`);
        expect(markdown).toEqual({ src, alt: 'pic', loading: 'lazy' });
        expect(imageOutcome(`<img src="${url}" alt="pic">`)).toEqual(markdown);
        expect(imageOutcome(`<IMG SRC="${url}" ALT="pic">`)).toEqual(markdown);
    });

    it('loads a remote image the same way in both spellings, whatever the HTML asks for', () => {
        const markdown = imageOutcome('![pic](https://example.com/a.png "Title")');
        expect(markdown).toEqual({ src: 'https://example.com/a.png', alt: 'pic', title: 'Title', loading: 'lazy' });
        expect(imageOutcome('<img src="https://example.com/a.png" alt="pic" title="Title">')).toEqual(markdown);
        // Fetch-related attributes are not on the list; the image still loads lazily from its own URL only.
        expect(imageOutcome('<img src="https://example.com/a.png" alt="pic" title="Title" loading="eager" fetchpriority="high"'
            + ' referrerpolicy="unsafe-url" crossorigin="use-credentials" decoding="sync" srcset="https://evil.example/b.png 2x"'
            + ' usemap="#m" ismap>')).toEqual(markdown);
        // Size is the one extra an HTML image may carry, as on GitHub.
        expect(imageOutcome('<img src="https://example.com/a.png" alt="pic" width="120" height="40">'))
            .toEqual({ src: 'https://example.com/a.png', alt: 'pic', width: '120', height: '40', loading: 'lazy' });
    });
});

describe('PrDescription HTML tag list', () => {
    /** The shared sanitizer's list, pinned here so any new tag in a PR description is a reviewed change. */
    const SHOWN = [
        'a', 'abbr', 'b', 'blockquote', 'br', 'center', 'code', 'dd', 'del', 'details', 'div', 'dl', 'dt',
        'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'ol', 'p',
        'picture', 'pre', 'q', 's', 'samp', 'small', 'source', 'span', 'strong', 'sub', 'summary', 'sup',
        'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'tt', 'u', 'ul',
    ];

    it('uses the shared sanitizer list, which stays small', () => {
        expect([...ALLOWED_TAGS].sort()).toEqual([...SHOWN].sort());
    });

    it('shows no element outside that list, whatever the description holds', () => {
        const others = [
            'script', 'style', 'link', 'meta', 'base', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
            'form', 'input', 'button', 'select', 'option', 'textarea', 'label', 'fieldset', 'output', 'dialog',
            'video', 'audio', 'track', 'canvas', 'svg', 'math', 'template', 'slot', 'portal', 'marquee', 'blink',
            'font', 'html', 'head', 'body', 'title', 'noscript', 'xmp', 'plaintext', 'image', 'isindex', 'keygen',
            'map', 'area', 'my-element',
        ];
        const description = others.map(tag => `<${tag} id="x" class="x" style="color:red" onclick="alert(1)">${tag}-text</${tag}>`).join('\n')
            + '\n\n' + others.map(tag => `<${tag.toUpperCase()}>x</${tag.toUpperCase()}>`).join(' ');
        const { container } = render(<PrDescription description={description} />);
        const el = container.querySelector('[data-testid="pr-review-summary-copy"]')!;
        const shown = new Set(Array.from(el.querySelectorAll('*')).map(node => node.tagName.toLowerCase()));
        for (const tag of shown) expect(SHOWN, tag).toContain(tag);
        for (const tag of others) expect(shown.has(tag), tag).toBe(false);
        expect(el.innerHTML).not.toMatch(/\s(?:on\w+|style|class|id)=/i);
    });
});
});

describe('PrConversationPanel', () => {
    it('renders the Activity timeline and an empty reply box without a canned draft button', () => {
        render(
            <PrConversationPanel
                events={buildTimelineFromRealData(
                    sampleThreads,
                    sampleCommits,
                    buildThreadGroupsFromThreads(sampleThreads),
                )}
            />,
        );
        expect(screen.getAllByTestId('pr-timeline-event').length).toBeGreaterThanOrEqual(2);
        const reply = screen.getByTestId('pr-reply-box') as HTMLTextAreaElement;
        expect(reply.value).toBe('');
        expect(screen.getByRole('heading', { name: 'Activity' })).toBeInTheDocument();
        expect(screen.queryByTestId('pr-draft-reply')).not.toBeInTheDocument();
    });
});

describe('PrAiGroupedThreads', () => {
    it('groups real threads into the three deterministic severity buckets', () => {
        const realThreads = [
            { id: 1, comments: [{ body: 'this looks like a real bug, crash on null' }] },
            { id: 2, comments: [{ body: 'nit: typo here' }] },
            { id: 3, comments: [{ body: 'general note about future work' }], threadContext: { filePath: 'src/foo.ts' } },
        ];
        render(
            <PrAiGroupedThreads
                groups={buildThreadGroupsFromThreads(realThreads)}
                totalThreads={realThreads.length}
            />,
        );
        const rows = screen.getAllByTestId('pr-ai-thread-group');
        expect(rows).toHaveLength(3);
        const severities = rows.map(row => row.getAttribute('data-severity'));
        expect(severities).toEqual(['blocking', 'non-blocking', 'noise']);
        expect(screen.getByTestId('pr-ai-thread-total').textContent).toContain('3');
        // header pill or severity tag — at least one mention of "blocking"
        expect(screen.getAllByText(/blocking/i).length).toBeGreaterThan(0);
    });

    it('renders nothing when there are no threads', () => {
        const { container } = render(<PrAiGroupedThreads groups={buildThreadGroupsFromThreads([])} totalThreads={0} />);
        expect(container).toBeEmptyDOMElement();
    });
});

describe('PrCommitTable', () => {
    it('renders one row per commit', () => {
        render(<PrCommitTable rows={[
            {
                sha: 'abcdef1234567890',
                shortSha: 'abcdef1',
                title: 'Fix retry handling',
                author: { displayName: 'Contributor Two' },
                committedAt: '2024-01-01T00:00:00Z',
            },
            {
                sha: '123456abcdef7890',
                shortSha: '123456a',
                title: 'Add retry tests',
                author: { displayName: 'Contributor Three' },
                committedAt: '2024-01-02T00:00:00Z',
            },
        ]} />);
        expect(screen.getAllByTestId('pr-commit-row')).toHaveLength(2);
        expect(screen.getByText('Fix retry handling')).toBeInTheDocument();
    });

    it('renders an empty state', () => {
        render(<PrCommitTable rows={[]} />);
        expect(screen.getByTestId('pr-commits-empty')).toBeInTheDocument();
    });
});

describe('PrChecksTable + PrMergeReadiness', () => {
    it('renders a row per check and a passing pill', () => {
        render(<PrChecksTable rows={buildCheckRowsFromChecks(sampleChecks)} />);
        expect(screen.getAllByTestId('pr-check-row')).toHaveLength(2);
        expect(screen.getByText(/passing/i)).toBeInTheDocument();
    });

    it('renders the merge readiness checklist', () => {
        render(<PrMergeReadiness items={buildMergeReadinessFromData({
            checks: sampleChecks,
            threads: [],
            reviewers: sampleReviewers,
        })} />);
        expect(screen.getAllByTestId('pr-merge-readiness-item').length).toBeGreaterThan(0);
    });
});

describe('PrFilesPanel', () => {
    const rawFilesDiff = [
        'diff --git a/src/foo.ts b/src/foo.ts',
        '--- a/src/foo.ts',
        '+++ b/src/foo.ts',
        '@@ -1,1 +1,2 @@',
        ' keep',
        '+added',
        'diff --git a/docs/readme.md b/docs/readme.md',
        '--- a/docs/readme.md',
        '+++ b/docs/readme.md',
        '@@ -1,1 +1,1 @@',
        '-old',
        '+new',
        'diff --git a/test/worker.ts b/test/worker.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/test/worker.ts',
        '@@ -0,0 +1,1 @@',
        '+ok',
        '',
    ].join('\n');
    const realDiff = parseDiffFileList(rawFilesDiff);

    it('renders a row per parsed file', () => {
        render(<PrFilesPanel files={realDiff} />);
        const rows = fileRows();
        expect(rows).toHaveLength(3);
    });

    it('filters files by the search input', () => {
        render(<PrFilesPanel files={realDiff} />);
        const search = screen.getByRole('textbox', { name: 'Search changed files by name or path' }) as HTMLInputElement;
        fireEvent.change(search, { target: { value: 'docs/' } });
        const rows = fileRows();
        rows.forEach(row => {
            expect(row.getAttribute('data-file-path')).toContain('docs/');
        });
    });

    it('changes the active file when a row is clicked', () => {
        render(<PrFilesPanel files={realDiff} />);
        const rows = fileRows();
        const target = rows.find(row => row.getAttribute('data-file-path') === 'test/worker.ts');
        expect(target).toBeTruthy();
        fireEvent.click(target!);
        expect(target).toHaveAttribute('aria-current', 'true');
    });

    it('renders an empty placeholder when there are no files', () => {
        render(<PrFilesPanel files={[]} />);
        // Split layout: both the file list and the diff panel report the empty state.
        expect(screen.getAllByText(/No file changes/i).length).toBeGreaterThan(0);
    });

    it('selects a file inline on row click without triggering the pop-out', () => {
        const onPopOut = vi.fn();
        render(<PrFilesPanel files={realDiff} onPopOut={onPopOut} />);
        const rows = fileRows();
        fireEvent.click(rows[0]);
        expect(onPopOut).not.toHaveBeenCalled();
    });

    it('calls onPopOut with the active file from the explicit pop-out button', () => {
        const onPopOut = vi.fn();
        render(<PrFilesPanel files={realDiff} diffText={rawFilesDiff} onPopOut={onPopOut} />);
        const target = fileRows()
            .find(row => row.getAttribute('data-file-path') === 'test/worker.ts');
        fireEvent.click(target!);
        fireEvent.click(screen.getByTestId('pr-diff-popout'));
        expect(onPopOut).toHaveBeenCalledWith('test/worker.ts');
    });

    it('renders the selected file diff inline and swaps to another file lazily', () => {
        render(<PrFilesPanel files={realDiff} diffText={rawFilesDiff} />);
        // Default selection (src/foo.ts) renders inline; other files are not rendered.
        const fooDiff = screen.getByTestId('pr-inline-diff');
        expect(fooDiff.textContent).toContain('added');
        expect(fooDiff.textContent).not.toContain('old');

        const readmeRow = fileRows()
            .find(row => row.getAttribute('data-file-path') === 'docs/readme.md');
        fireEvent.click(readmeRow!);
        const readmeDiff = screen.getByTestId('pr-inline-diff');
        expect(readmeDiff.textContent).toContain('old');
        expect(readmeDiff.textContent).toContain('new');
    });

    it('shows file rows by basename (not full path) inside their parent folder', () => {
        render(<PrFilesPanel files={realDiff} />);
        const rows = fileRows();
        const labels = rows.map(row => row.querySelector('.git-review-file-name strong')?.textContent);
        expect(labels.sort()).toEqual(['foo.ts', 'readme.md', 'worker.ts']);
    });

    it('renders folder rows in tree mode by default', () => {
        render(<PrFilesPanel files={realDiff} />);
        const folders = Array.from(screen.getByRole('complementary', { name: 'Changed files' }).querySelectorAll<HTMLElement>('[aria-expanded]')).filter(el => el.classList.contains('git-review-directory'));
        const names = folders.map(f => f.getAttribute('aria-label'));
        expect(names.sort()).toEqual(['docs', 'src', 'test'].sort());
    });

    it('collapses a folder when its row is clicked, hiding its files', () => {
        render(<PrFilesPanel files={realDiff} />);
        const docsFolder = Array.from(screen.getByRole('complementary', { name: 'Changed files' }).querySelectorAll<HTMLElement>('[aria-expanded]')).filter(el => el.classList.contains('git-review-directory'))
            .find(f => f.getAttribute('aria-label') === 'docs');
        expect(docsFolder).toBeTruthy();
        expect(docsFolder!.getAttribute('aria-expanded')).toBe('true');
        expect(
            fileRows().some(r => r.getAttribute('data-file-path') === 'docs/readme.md'),
        ).toBe(true);
        fireEvent.click(docsFolder!);
        const visible = fileRows()
            .map(r => r.getAttribute('data-file-path'));
        expect(visible).not.toContain('docs/readme.md');
        expect(visible).toContain('src/foo.ts');
        expect(visible).toContain('test/worker.ts');
    });

    it('switches to flat mode and shows each file directory with its basename', () => {
        render(<PrFilesPanel files={realDiff} />);
        fireEvent.click(screen.getByRole('button', { name: 'Flat', exact: true }));
        expect(screen.getByRole('complementary', { name: 'Changed files' }).querySelector('.git-review-directory')).toBeNull();
        const basenames = fileRows()
            .map(row => row.querySelector('.git-review-file-name strong')?.textContent);
        expect(basenames.sort()).toEqual(['foo.ts', 'readme.md', 'worker.ts']);
        fileRows().forEach(row => {
            expect(row.querySelector('.git-review-file-name small')?.textContent).toBe(row.getAttribute('data-file-path')?.split('/').slice(0, -1).join('/'));
        });
    });

    it('uses the compact shared rows for long paths, with separate basename and change counts', () => {
        const path = 'packages/coc/src/server/spa/client/react/features/pull-requests/very-long-component-name.tsx';
        render(<PrFilesPanel files={[{ path, status: 'M', additions: 2, deletions: 1 }]} />);
        const nav = screen.getByRole('complementary', { name: 'Changed files' });
        const row = nav.querySelector('[data-file-path]')!;
        expect(row.querySelector('.git-review-file-name strong')?.textContent).toBe('very-long-component-name.tsx');
        expect(row.querySelector('.git-review-counts')?.textContent).toBe('+2−1');
        expect(nav.querySelector('.git-review-directory')).toHaveAttribute('aria-label', 'packages/coc/src/server/spa/client/react/features/pull-requests');
        expect(nav.querySelector('.git-review-file-list')).toBeTruthy();
    });

});

// suppress unused import warning when running through transformer
void vi;
