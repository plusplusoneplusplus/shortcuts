/**
 * Main HTML generator for the CoC (Copilot Of Copilot) dashboard.
 * Returns a complete <!DOCTYPE html> string. By default the page links the
 * bundle as hashed `/assets/` URLs, so browsers cache it for good and the
 * server can send it compressed; `inlineAssets` inlines it instead.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import type { DashboardOptions } from './types';
import { escapeHtml } from './helpers';
import { DASHBOARD_DIST_DIR } from './dashboard-dist';

const bundleCssPath = path.join(DASHBOARD_DIST_DIR, 'bundle.css');
const bundleJsPath = path.join(DASHBOARD_DIST_DIR, 'bundle.js');

interface BundleFile {
    /** Raw bytes, served from `/assets/`. */
    bytes: Buffer;
    /** UTF-8 text, for inlining. Decoded lazily. */
    text?: string;
    mtime: number;
    /** First 16 hex chars of the SHA-256 of `bytes`; part of the asset URL. */
    hash: string;
}

let cachedCss: BundleFile | null = null;
let cachedJs: BundleFile | null = null;

const EMPTY_HASH = crypto.createHash('sha256').digest('hex').slice(0, 16);

function readBundleFile(filePath: string, cache: BundleFile | null): BundleFile {
    try {
        const stat = fs.statSync(filePath);
        const mtime = stat.mtimeMs;
        if (cache && cache.mtime === mtime) {
            return cache;
        }
        const bytes = fs.readFileSync(filePath);
        return { bytes, mtime, hash: crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16) };
    } catch {
        if (cache) {return cache;}
        return { bytes: Buffer.alloc(0), mtime: 0, hash: EMPTY_HASH };
    }
}

function bundleText(file: BundleFile): string {
    if (file.text === undefined) {file.text = file.bytes.toString('utf-8');}
    return file.text;
}

function getBundleCss(): string {
    cachedCss = readBundleFile(bundleCssPath, cachedCss);
    return bundleText(cachedCss);
}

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
 * Only the inline path needs this; `/assets/` serves the bundle as its own file.
 */
export function escapeInlineScript(js: string): string {
    return js.replace(/<(!--|\/?script)/gi, '\\x3C$1');
}

let cachedInlineJs: { hash: string; inline: string } | null = null;

function getBundleJs(): string {
    cachedJs = readBundleFile(bundleJsPath, cachedJs);
    if (!cachedInlineJs || cachedInlineJs.hash !== cachedJs.hash) {
        cachedInlineJs = { hash: cachedJs.hash, inline: escapeInlineScript(bundleText(cachedJs)) };
    }
    return cachedInlineJs.inline;
}

/** A dashboard bundle file as served from `/assets/bundle.<hash>.<ext>`. */
export interface DashboardAsset {
    kind: 'css' | 'js';
    hash: string;
    bytes: Buffer;
    contentType: string;
}

/** Current bundle.css / bundle.js with their content hashes (re-read when the file changes). */
export function getDashboardAsset(kind: 'css' | 'js'): DashboardAsset {
    if (kind === 'css') {
        cachedCss = readBundleFile(bundleCssPath, cachedCss);
        return { kind, hash: cachedCss.hash, bytes: cachedCss.bytes, contentType: 'text/css; charset=utf-8' };
    }
    cachedJs = readBundleFile(bundleJsPath, cachedJs);
    return { kind, hash: cachedJs.hash, bytes: cachedJs.bytes, contentType: 'application/javascript; charset=utf-8' };
}

/** Public URL of a bundle file. The hash makes it safe to cache forever. */
export function dashboardAssetUrl(kind: 'css' | 'js'): string {
    return `/assets/bundle.${getDashboardAsset(kind).hash}.${kind}`;
}

/**
 * Identity of the dashboard code this server serves right now: a hash of the
 * bundle CSS and JS content only. It stays the same across restarts and config
 * changes, and changes only when the bundle itself changes. An open tab
 * compares the id embedded in its page with the one `/api/health` reports to
 * tell whether it runs old code.
 */
export function getDashboardBuildId(): string {
    const css = getDashboardAsset('css').hash;
    const js = getDashboardAsset('js').hash;
    return crypto.createHash('sha256').update(css).update(js).digest('hex').slice(0, 16);
}

/** Matches `/assets/bundle.<hash>.css|js`. */
export const DASHBOARD_ASSET_PATH = /^\/assets\/bundle\.([0-9a-f]{16})\.(css|js)$/;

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
    const hash = crypto.createHash('sha256').update(css.bytes).update(js.bytes).update(processNonce).update(String(rev)).digest('hex').slice(0, 16);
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
        inlineAssets = false,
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
    ${inlineAssets ? `<style>
${getBundleCss()}
    </style>` : `<link rel="stylesheet" href="${dashboardAssetUrl('css')}">`}
</head>
<body>
    <div id="app-root"></div>
    <script>
        window.__DASHBOARD_CONFIG__ = {
            apiBasePath: '${escapeHtml(apiBasePath)}',
            wsPath: '${escapeHtml(wsPath)}',
            version: '${escapeHtml(getBundleETag())}',
            buildId: '${escapeHtml(getDashboardBuildId())}'${hostname ? `,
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
    ${inlineAssets ? `<script>
${getBundleJs()}
    </script>` : `<script src="${dashboardAssetUrl('js')}"></script>`}
</body>
</html>`;
}
