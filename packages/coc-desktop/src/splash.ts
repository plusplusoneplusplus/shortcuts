/**
 * CoC Desktop — splash / loading screen (AC-03).
 *
 * A tiny, self-contained loading window shown while the embedded CoC server
 * boots. It renders to an inline `data:` URL so it needs no bundled asset file
 * (the SPA itself is always loaded over `http://127.0.0.1:<port>` — never a
 * `file://` path — this splash is the only thing rendered from local markup).
 *
 * This module imports NOTHING from `electron`, so the renderer is unit-testable
 * under plain Node/vitest.
 */

import { tr, desktopLanguage } from './i18n';

/** What the splash is currently communicating. */
export type SplashState =
    | { phase: 'loading'; message?: string }
    | { phase: 'error'; message: string; oldServer?: boolean };

/** Where the error's "Open with the old server" button goes; the main process catches it. */
export const OLD_SERVER_URL = 'coc-splash://old-server';

/** Escape a string for safe interpolation into HTML text content. */
function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

const APP_NAME = 'CoC';

/**
 * Build the full HTML document for the splash window in a given state.
 * `loading` shows an animated spinner; `error` shows the failure message, with
 * a button to start the old server when `oldServer` is set.
 */
export function renderSplashHtml(state: SplashState): string {
    const appName = APP_NAME;
    const isError = state.phase === 'error';
    const heading = isError ? tr('app.failedToStart') : appName;
    const detail =
        state.phase === 'error'
            ? escapeHtml(state.message)
            : escapeHtml(state.message ?? tr('app.startingServer'));
    const button = isError && state.oldServer ? `<a class="button" href="${OLD_SERVER_URL}">${escapeHtml(tr('app.openWithOldServer'))}</a>` : '';
    const spinner = isError ? '' : '<div class="spinner" aria-hidden="true"></div>';

    return `<!doctype html>
<html lang="${desktopLanguage()}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
<title>${escapeHtml(appName)}</title>
<style>
  :root { color-scheme: dark; }
  html, body { height: 100%; margin: 0; }
  body {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 18px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #0d1117;
    color: #e6edf3;
    user-select: none;
    -webkit-user-select: none;
  }
  .brand { font-size: 28px; font-weight: 600; letter-spacing: 0.5px; }
  .detail { font-size: 13px; color: ${isError ? '#ff7b72' : '#8b949e'}; max-width: 360px; text-align: center; padding: 0 16px; }
  .button {
    font-size: 13px; padding: 6px 14px; border-radius: 6px;
    border: 1px solid #30363d; background: #21262d; color: #e6edf3; text-decoration: none;
  }
  .button:hover, .button:focus-visible { background: #30363d; }
  .spinner {
    width: 28px; height: 28px;
    border: 3px solid #30363d;
    border-top-color: #8577f5;
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
</head>
<body>
  ${spinner}
  <div class="brand">${escapeHtml(heading)}</div>
  <div class="detail">${detail}</div>
  ${button}
</body>
</html>`;
}

/** Build a `data:` URL for the splash document, ready for `BrowserWindow.loadURL`. */
export function splashDataUrl(state: SplashState): string {
    return `data:text/html;charset=utf-8,${encodeURIComponent(renderSplashHtml(state))}`;
}
