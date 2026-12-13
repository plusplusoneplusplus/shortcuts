/**
 * Main HTML generator for the CoC (Copilot Of Copilot) dashboard.
 * Returns a complete <!DOCTYPE html> string with inlined <style> and <script>.
 * No external CDN dependencies — everything is inline.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import type { DashboardOptions } from './types';
import { escapeHtml } from './helpers';
import { DASHBOARD_DIST_DIR } from './dashboard-dist';

const bundleCssPath = path.join(DASHBOARD_DIST_DIR, 'bundle.css');
const bundleJsPath = path.join(DASHBOARD_DIST_DIR, 'bundle.js');

let cachedCss: { content: string; mtime: number } | null = null;
let cachedJs: { content: string; mtime: number } | null = null;

function readBundleFile(filePath: string, cache: { content: string; mtime: number } | null): { content: string; mtime: number } {
    try {
        const stat = fs.statSync(filePath);
        const mtime = stat.mtimeMs;
        if (cache && cache.mtime === mtime) {
            return cache;
        }
        return { content: fs.readFileSync(filePath, 'utf-8'), mtime };
    } catch {
        if (cache) return cache;
        return { content: '', mtime: 0 };
    }
}

function getBundleCss(): string {
    cachedCss = readBundleFile(bundleCssPath, cachedCss);
    return cachedCss.content;
}

let cachedInlineJs: { source: string; inline: string } | null = null;

/**
 * Make a script safe to inline in a classic `<script>` element.
 *
 * The HTML tokenizer treats `<!--` inside script data as the start of an
 * "escaped" section, and a later `<script` inside it as a nested script that
 * only a `</script>` ends. A bundle that contains `<!--` without a matching
 * `-->` and then `<script` (both appear in highlighters and sanitizers) makes
 * the browser swallow the real closing tag, so the whole bundle never runs and
 * the dashboard stays blank. `\x3C` reads as `<` in JS strings, templates and
 * regular expressions, so escaping these sequences changes nothing at runtime.
 */
export function escapeInlineScript(js: string): string {
    return js.replace(/<(!--|\/?script)/gi, '\\x3C$1');
}

function getBundleJs(): string {
    cachedJs = readBundleFile(bundleJsPath, cachedJs);
    if (!cachedInlineJs || cachedInlineJs.source !== cachedJs.content) {
        cachedInlineJs = { source: cachedJs.content, inline: escapeInlineScript(cachedJs.content) };
    }
    return cachedInlineJs.inline;
}

let cachedETag: { hash: string; cssMtime: number; jsMtime: number; configRevision: number } | null = null;

/**
 * Nonce unique to this server process.  Included in the ETag so that every
 * server restart invalidates the browser's cached SPA HTML.  This prevents
 * stale inline bundles from being served via 304 when the bundle files were
 * rebuilt between restarts.
 */
const processNonce = crypto.randomBytes(4).toString('hex');

/**
 * Compute a short SHA-256 ETag from the bundle CSS + JS content plus a
 * per-process nonce and optional config revision.  The nonce ensures that
 * a server restart always invalidates the browser cache; the config
 * revision ensures that admin config changes invalidate cached SPA HTML
 * containing stale feature flags.
 * Cached alongside mtime + revision — only rehashed when files or revision change.
 */
export function getBundleETag(configRevision?: number): string {
    const css = (cachedCss = readBundleFile(bundleCssPath, cachedCss));
    const js = (cachedJs = readBundleFile(bundleJsPath, cachedJs));
    const rev = configRevision ?? 0;
    if (cachedETag && cachedETag.cssMtime === css.mtime && cachedETag.jsMtime === js.mtime && cachedETag.configRevision === rev) {
        return cachedETag.hash;
    }
    const hash = crypto.createHash('sha256').update(css.content).update(js.content).update(processNonce).update(String(rev)).digest('hex').slice(0, 16);
    const etag = `"${hash}"`;
    cachedETag = { hash: etag, cssMtime: css.mtime, jsMtime: js.mtime, configRevision: rev };
    return etag;
}

/** JSON.stringify with `<` escaped so the payload is safe inside a <script> tag. */
function safeJsonForScript(value: unknown): string {
    return JSON.stringify(value ?? {}).replace(/</g, '\\u003c');
}

export function generateDashboardHtml(options: DashboardOptions = {}): string {
    const {
        hostname,
        title = hostname ? `CoC @ ${hostname}` : 'CoC (Copilot Of Copilot)',
        theme = 'auto',
        wsPath = '/ws',
        apiBasePath = '/api',
        features,
        containerMode,
        reviewFilePath,
        projectDir,
        bindAddress,
    } = options;

    const themeAttr = theme === 'auto' ? '' : ` data-theme="${theme === 'dark' ? 'dark' : 'light'}"`;

    return `<!DOCTYPE html>
<html lang="en"${themeAttr}>
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, interactive-widget=resizes-content">
    <title>${escapeHtml(title)}</title>
    <link rel="icon" type="image/svg+xml" href="/icon.svg">
    <!-- highlight.js 11.9.0 — syntax highlighting (review editor) -->
    <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github.min.css" id="hljs-light">
    <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github-dark.min.css" id="hljs-dark" disabled>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js"><\/script>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/languages/powershell.min.js"><\/script>
    <style>
${getBundleCss()}
    </style>
</head>
<body>
    <div id="app-root"></div>
    <script>
        window.__DASHBOARD_CONFIG__ = {
            apiBasePath: '${escapeHtml(apiBasePath)}',
            wsPath: '${escapeHtml(wsPath)}',
            version: '${escapeHtml(getBundleETag())}'${hostname ? `,
            hostname: '${escapeHtml(hostname)}'` : ''},
            containerMode: ${!!containerMode}${bindAddress ? `,
            bindAddress: '${escapeHtml(bindAddress)}'` : ''},
            features: ${safeJsonForScript(features)}
        };
    </script>${reviewFilePath ? `
    <script>
        window.__REVIEW_CONFIG__ = {
            apiBasePath: '${escapeHtml(apiBasePath)}',
            wsPath: '${escapeHtml(wsPath)}',
            filePath: '${escapeHtml(reviewFilePath)}',
            projectDir: '${escapeHtml(projectDir || '')}'
        };
    </script>` : ''}
    <script>
${getBundleJs()}
    </script>
</body>
</html>`;
}
