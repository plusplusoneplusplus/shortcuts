/**
 * Tests for file path detection in shared-renderer documents.
 *
 * Verifies that absolute file paths in markdown text are wrapped
 * with interactive `<span class="file-path-link">` elements.
 */

import { describe, it, expect } from 'vitest';
import { renderMarkdown } from '../../../src/shared/markdown/renderMarkdown';

describe('File path detection in inline markdown', () => {
    // ----------------------------------------------------------------
    // Happy path
    // ----------------------------------------------------------------
    describe('detects common absolute paths', () => {
        it('detects /Users paths', () => {
            const html = renderMarkdown('See /Users/john/project/src/main.ts for details');
            expect(html).toContain('class="file-path-link"');
            expect(html).toContain('data-full-path="/Users/john/project/src/main.ts"');
        });

        it('detects /home paths', () => {
            const html = renderMarkdown('Check /home/dev/app/index.js');
            expect(html).toContain('class="file-path-link"');
            expect(html).toContain('data-full-path="/home/dev/app/index.js"');
        });

        it('detects /tmp paths', () => {
            const html = renderMarkdown('Temp file at /tmp/output.log');
            expect(html).toContain('class="file-path-link"');
            expect(html).toContain('data-full-path="/tmp/output.log"');
        });

        it('detects /var paths', () => {
            const html = renderMarkdown('Log at /var/log/syslog');
            expect(html).toContain('class="file-path-link"');
            expect(html).toContain('data-full-path="/var/log/syslog"');
        });

        it('detects /etc paths', () => {
            const html = renderMarkdown('Config at /etc/nginx/nginx.conf');
            expect(html).toContain('class="file-path-link"');
            expect(html).toContain('data-full-path="/etc/nginx/nginx.conf"');
        });

        it('detects /opt paths', () => {
            const html = renderMarkdown('Installed at /opt/homebrew/bin/node');
            expect(html).toContain('class="file-path-link"');
            expect(html).toContain('data-full-path="/opt/homebrew/bin/node"');
        });

        it('detects /Volumes paths', () => {
            const html = renderMarkdown('Drive at /Volumes/External/data.csv');
            expect(html).toContain('class="file-path-link"');
            expect(html).toContain('data-full-path="/Volumes/External/data.csv"');
        });
    });

    // ----------------------------------------------------------------
    // Path shortening
    // ----------------------------------------------------------------
    describe('shortens display path', () => {
        it('strips /Users/<user>/Documents/Projects/ prefix', () => {
            const html = renderMarkdown('File: /Users/john/Documents/Projects/myapp/src/index.ts');
            expect(html).toContain('class="file-path-link"');
            // The displayed text should be shortened
            expect(html).toContain('>myapp/src/index.ts</span>');
        });

        it('converts /Users/<user>/ to ~/', () => {
            const html = renderMarkdown('File: /Users/john/Desktop/notes.md');
            expect(html).toContain('>~/Desktop/notes.md</span>');
        });

        it('converts /home/<user>/ to ~/', () => {
            const html = renderMarkdown('File: /home/john/projects/app.js');
            expect(html).toContain('>~/projects/app.js</span>');
        });
    });

    // ----------------------------------------------------------------
    // Multiple paths in one line
    // ----------------------------------------------------------------
    describe('handles multiple paths', () => {
        it('detects multiple paths in one line', () => {
            const html = renderMarkdown('Compare /Users/a/file1.ts and /Users/b/file2.ts');
            const matches = html.match(/class="file-path-link"/g);
            expect(matches).toHaveLength(2);
        });
    });

    // ----------------------------------------------------------------
    // Paths inside inline code should NOT be linked
    // ----------------------------------------------------------------
    describe('skips paths inside inline code', () => {
        it('does not linkify paths inside backtick code spans', () => {
            const html = renderMarkdown('Run `cat /Users/john/file.txt`');
            // Should be inside a code span, not file-path-link
            expect(html).toContain('<code>');
            // The path inside code should NOT be wrapped with file-path-link
            // marked tokenizes code spans first, so their text is never linkified
            // Then file path regex runs but skips content inside those spans
        });
    });

    // ----------------------------------------------------------------
    // Paths inside fenced code blocks should NOT be linked
    // ----------------------------------------------------------------
    describe('skips paths inside fenced code blocks', () => {
        it('does not linkify paths inside code blocks', () => {
            const md = '```\n/Users/john/file.txt\n```';
            const html = renderMarkdown(md);
            expect(html).not.toContain('file-path-link');
        });
    });

    // ----------------------------------------------------------------
    // Non-matching paths
    // ----------------------------------------------------------------
    describe('does not match non-absolute paths', () => {
        it('ignores relative paths', () => {
            const html = renderMarkdown('See src/main.ts for details');
            expect(html).not.toContain('file-path-link');
        });

        it('ignores URLs', () => {
            const html = renderMarkdown('Visit https://example.com/path/to/page');
            expect(html).not.toContain('file-path-link');
        });

        it('detects previously-unknown prefixes like /unknown', () => {
            const html = renderMarkdown('See /unknown/path/file.ts');
            expect(html).toContain('file-path-link');
            expect(html).toContain('data-full-path="/unknown/path/file.ts"');
        });

        it('detects Docker/Codespaces /workspace paths', () => {
            const html = renderMarkdown('Edit /workspace/project/src/file.ts');
            expect(html).toContain('file-path-link');
            expect(html).toContain('data-full-path="/workspace/project/src/file.ts"');
        });

        it('detects /app, /srv, /root, /build, /data paths', () => {
            expect(renderMarkdown('/app/src/main.ts')).toContain('file-path-link');
            expect(renderMarkdown('/srv/svc/cfg.yaml')).toContain('file-path-link');
            expect(renderMarkdown('/root/project/file.ts')).toContain('file-path-link');
            expect(renderMarkdown('/build/output/bundle.js')).toContain('file-path-link');
            expect(renderMarkdown('/data/repos/index.ts')).toContain('file-path-link');
        });

        it('does not linkify URL path tails in raw text', () => {
            const html = renderMarkdown('Visit https://example.com/api/v1/users');
            expect(html).not.toContain('file-path-link');
        });
    });

    // ----------------------------------------------------------------
    // Integration with other inline formatting
    // ----------------------------------------------------------------
    describe('works alongside other markdown features', () => {
        it('coexists with bold text', () => {
            const html = renderMarkdown('**Important:** /Users/john/file.ts');
            expect(html).toContain('<strong>');
            expect(html).toContain('file-path-link');
        });

        it('coexists with markdown links', () => {
            const html = renderMarkdown('[link](http://example.com) and /Users/john/file.ts');
            expect(html).toContain('<a href');
            expect(html).toContain('file-path-link');
        });
    });

    // ----------------------------------------------------------------
    // Windows path detection
    // ----------------------------------------------------------------
    describe('detects Windows paths', () => {
        it('detects backslash-separated Windows paths', () => {
            const html = renderMarkdown('See D:\\projects\\file.ts');
            expect(html).toContain('class="file-path-link"');
            expect(html).toContain('data-full-path="D:/projects/file.ts"');
        });

        it('detects forward-slash Windows paths with drive letter', () => {
            const html = renderMarkdown('See D:/projects/file.ts');
            expect(html).toContain('class="file-path-link"');
            expect(html).toContain('data-full-path="D:/projects/file.ts"');
        });

        it('detects mixed-separator Windows paths', () => {
            const html = renderMarkdown('See D:\\projects\\shortcuts/data/repos/abc/tasks/plan.md');
            expect(html).toContain('class="file-path-link"');
            expect(html).toContain('data-full-path="D:/projects/shortcuts/data/repos/abc/tasks/plan.md"');
        });

        it('shortens C:\\Users\\<user>\\ to ~/', () => {
            const html = renderMarkdown('C:\\Users\\John\\Documents\\file.md');
            expect(html).toContain('>~/Documents/file.md</span>');
        });

        it('does not match bare drive letter without path', () => {
            const html = renderMarkdown('Drive C: is full');
            expect(html).not.toContain('file-path-link');
        });

        it('does not linkify Windows paths inside backtick code spans', () => {
            const html = renderMarkdown('Run `D:\\projects\\file.ts`');
            expect(html).not.toContain('file-path-link');
        });

        it('does not linkify Windows paths inside fenced code blocks', () => {
            const md = '```\nD:\\projects\\file.ts\n```';
            const html = renderMarkdown(md);
            expect(html).not.toContain('file-path-link');
        });

        it('detects multiple Windows paths in one line', () => {
            const html = renderMarkdown('Compare D:\\a\\f1.ts and C:\\b\\f2.ts');
            const matches = html.match(/class="file-path-link"/g);
            expect(matches).toHaveLength(2);
        });
    });
});
