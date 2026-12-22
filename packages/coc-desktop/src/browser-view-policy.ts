/**
 * CoC Desktop — browser tab — pure policy.
 *
 * The SPA's right panel can host general web pages in "browser" tabs. The main
 * process routes each view to its engine (see `browser-view-host.ts`).
 * Everything decidable without Electron lives here so it is unit-testable
 * under plain Node, the same split as `html-page-policy.ts` / `file-preview-host.ts`.
 *
 * SECURITY — remote pages never carry the CoC preload and run with
 * `contextIsolation` + `sandbox` + normal TLS validation. This module is the gate for:
 *   - which URLs the SPA may load ({@link validateBrowserUrl}: http(s) only);
 *   - where a page may navigate itself ({@link classifyBrowserNavigation});
 *   - what `window.open` does ({@link classifyBrowserWindowOpen}): pop-up
 *     windows (sign-in flows) get a sandboxed child window, other new-window
 *     links become another CoC browser tab in the opener's engine.
 * Engine profiles are persistent and installation-wide, isolated from CoC
 * itself and local HTML page tabs.
 */

/** Longest URL accepted from the SPA. */
const MAX_URL_LENGTH = 8192;

/** Outcome of validating a URL the SPA asked the main process to load. */
export type BrowserUrlCheck =
    | { ok: true; url: string }
    | { ok: false; reason: 'invalid' | 'unsupported' };

function parse(url: unknown): URL | null {
    if (typeof url !== 'string' || !url.trim() || url.length > MAX_URL_LENGTH || /[\u0000-\u001f]/.test(url)) {
        return null;
    }
    try {
        return new URL(url.trim());
    } catch {
        return null;
    }
}

function isHttp(url: URL): boolean {
    return url.protocol === 'http:' || url.protocol === 'https:';
}

/**
 * Validate a URL the SPA asked to load. The SPA already normalizes typed
 * input (bare domains get `https://`); the main process only re-checks that the
 * result is an absolute http(s) URL.
 */
export function validateBrowserUrl(url: unknown): BrowserUrlCheck {
    const parsed = parse(url);
    if (!parsed || !parsed.hostname || parsed.href.length > MAX_URL_LENGTH) {
        return { ok: false, reason: 'invalid' };
    }
    if (!isHttp(parsed)) {
        return { ok: false, reason: 'unsupported' };
    }
    return { ok: true, url: parsed.href };
}

/** What to do with a top-level navigation started by the page. */
export type BrowserNavDecision = 'allow' | 'deny';

/**
 * Decide a top-level navigation (`will-navigate` / `will-redirect`). Web
 * pages navigate freely across http(s) and `about:blank`; everything else
 * (custom app schemes, `file:`, `javascript:`, `data:`) is denied.
 */
export function classifyBrowserNavigation(targetUrl: string): BrowserNavDecision {
    const target = parse(targetUrl);
    if (!target) {
        return 'deny';
    }
    return isHttp(target) || target.href === 'about:blank' ? 'allow' : 'deny';
}

/** What to do with a `window.open` / `target=_blank` from the page. */
export type BrowserWindowOpenDecision = 'popup' | 'tab' | 'deny';

/**
 * Decide a `window.open`. Electron reports `new-window` for scripted opens
 * that ask for window features (sign-in pop-ups); those get a real sandboxed
 * child window so `window.opener` messaging works. Plain new-window links
 * (`foreground-tab`, `background-tab`, `default`) open another CoC browser tab.
 * `about:blank` is only allowed for pop-ups, which commonly open blank and
 * then set their location.
 */
export function classifyBrowserWindowOpen(targetUrl: string, disposition: string): BrowserWindowOpenDecision {
    const target = parse(targetUrl);
    const popup = disposition === 'new-window';
    if (!target) {
        return popup && (targetUrl === '' || targetUrl === 'about:blank') ? 'popup' : 'deny';
    }
    if (target.href === 'about:blank') {
        return popup ? 'popup' : 'deny';
    }
    if (!isHttp(target)) {
        return 'deny';
    }
    return popup ? 'popup' : 'tab';
}

/** Session keys are SPA-chosen concrete owner identities (workspace id or clone routing ref). */
export function isValidBrowserSessionKey(key: unknown): key is string {
    return typeof key === 'string' && key.length > 0 && key.length <= 1024 && !/[\u0000-\u001f]/.test(key);
}

/**
 * Strip Electron and app tokens from the default user agent so sites treat the
 * tab like the matching Chrome build (some sign-in pages refuse "Electron").
 */
export function browserUserAgent(defaultUserAgent: string): string {
    return defaultUserAgent
        .split(' ')
        .filter((token) => !/^(Electron|coc[\w.-]*|CoC[\w.-]*)\//.test(token))
        .join(' ');
}

/** Permission requests a browser tab may be granted; everything else is denied. */
const ALLOWED_PERMISSIONS: readonly string[] = ['clipboard-sanitized-write', 'fullscreen'];

/** Whether a page permission request (camera, notifications, …) is granted. */
export function isBrowserPermissionAllowed(permission: string): boolean {
    return ALLOWED_PERMISSIONS.includes(permission);
}

export function hardenedBrowserPreferences(profile: Electron.Session): Electron.WebPreferences & { disablePopups: boolean } {
    return {
        session: profile, contextIsolation: true, sandbox: true,
        nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
        webviewTag: false, webSecurity: true, allowRunningInsecureContent: false,
        plugins: false, experimentalFeatures: false,
        // Only the main-process window-open handler may authorize a popup.
        disablePopups: false,
    };
}

/** Replace renderer-supplied privileges, including preferences Electron does not type. */
export function sanitizeWebviewAttach(
    preferences: Electron.WebPreferences, params: Record<string, string>, profile: Electron.Session,
    authorizedFileSrc?: string,
): boolean {
    if (authorizedFileSrc !== undefined) {
        if (params.src !== authorizedFileSrc || parse(authorizedFileSrc)?.protocol !== 'file:') return false;
    } else if (!validateBrowserUrl(params.src).ok) return false;
    for (const key of Object.keys(preferences)) Reflect.deleteProperty(preferences, key);
    Object.assign(preferences, hardenedBrowserPreferences(profile));
    for (const key of ['preload', 'preloadURL', 'webpreferences', 'allowpopups', 'disablewebsecurity']) delete params[key];
    params.httpreferrer = '';
    params.useragent = '';
    return true;
}

// ── IPC contract ────────────────────────────────────────────────────────────
// preload.ts re-declares these as literals (its sandboxed `require` cannot load
// this module); preload.test.ts keeps the two in sync.

/** SPA → main (invoke): open a view `(viewId, source, sessionKey, relatedEngine?)` → {@link BrowserOpenResult}; `source` is a {@link BrowserSource} or a bare URL string. */
export const BROWSER_VIEW_OPEN_CHANNEL = 'coc-desktop:browser-view-open';
export const BROWSER_VIEW_ADOPT_CHANNEL = 'coc-desktop:browser-view-adopt';
/** SPA → main (invoke): load a new URL in an existing view `(viewId, url)` → {@link BrowserOpenResult}. */
export const BROWSER_VIEW_NAVIGATE_CHANNEL = 'coc-desktop:browser-view-navigate';
/** SPA → main: history / load control `(viewId, action)` where action is a {@link BrowserNavAction}. */
export const BROWSER_VIEW_NAV_CHANNEL = 'coc-desktop:browser-view-nav';
/** SPA → main: place the view `(viewId, rect)`; a null/empty rect hides it. */
export const BROWSER_VIEW_SET_BOUNDS_CHANNEL = 'coc-desktop:browser-view-set-bounds';
/** SPA → main: hide the view `(viewId)` without destroying it. */
export const BROWSER_VIEW_HIDE_CHANNEL = 'coc-desktop:browser-view-hide';
/** SPA → main: destroy the view and its pop-ups `(viewId)`. */
export const BROWSER_VIEW_CLOSE_CHANNEL = 'coc-desktop:browser-view-close';
/** SPA → main (invoke): open an http(s) URL in the system browser `(url)` → boolean. */
export const BROWSER_OPEN_EXTERNAL_CHANNEL = 'coc-desktop:browser-open-external';
/** main → SPA: {@link BrowserViewState} updates for every view the SPA owns. */
export const BROWSER_VIEW_STATE_CHANNEL = 'coc-desktop:browser-view-state';
/** main → SPA: {@link BrowserNewTabRequest} when a page opens a new-window link. */
export const BROWSER_VIEW_NEW_TAB_CHANNEL = 'coc-desktop:browser-view-new-tab';
/** main → SPA: {@link BrowserDownloadEvent} for an unavailable download or explicit external handoff. */
export const BROWSER_VIEW_DOWNLOAD_CHANNEL = 'coc-desktop:browser-view-download';
export const BROWSER_PREFERENCES_GET_CHANNEL = 'coc-desktop:browser-preferences-get';
export const BROWSER_PREFERENCES_SET_CHANNEL = 'coc-desktop:browser-preferences-set';
export const BROWSER_PAGE_ZOOM_SET_CHANNEL = 'coc-desktop:browser-page-zoom-set';
export const BROWSER_CLICKONCE_SET_CHANNEL = 'coc-desktop:browser-clickonce-set';
export const BROWSER_PREFERENCES_CHANGED_CHANNEL = 'coc-desktop:browser-preferences-changed';
export const BROWSER_IMPORT_COOKIES_CHANNEL = 'coc-desktop:browser-import-cookies';
/** SPA → main: ask the user, then read the shown site's cookies for one of their servers `(viewId, sessionKey, serverName)`. */
export const BROWSER_SHARE_SIGN_IN_CHANNEL = 'coc-desktop:browser-share-sign-in';
export const BROWSER_CLEAR_DATA_CHANNEL = 'coc-desktop:browser-clear-data';
/** SPA → main: read-only site information for one owned view `(viewId, sessionKey)`. */
export const BROWSER_SITE_INFO_CHANNEL = 'coc-desktop:browser-site-info';
/** main → SPA: native close shortcut; the active panel owns tab teardown. */
export const BROWSER_VIEW_CLOSE_REQUESTED_CHANNEL = 'coc-desktop:browser-view-close-requested';
/** main → SPA: native address shortcut; the active owning browser focuses its address. */
export const BROWSER_VIEW_FOCUS_ADDRESS_REQUESTED_CHANNEL = 'coc-desktop:browser-view-focus-address-requested';
/** main → SPA: native add-tab shortcut; the active panel opens its shared menu. */
export const BROWSER_VIEW_OPEN_MENU_REQUESTED_CHANNEL = 'coc-desktop:browser-view-open-menu-requested';
/** main → SPA: native reopen-closed-tab shortcut; the active owning panel restores its newest closed web tab. */
export const BROWSER_VIEW_REOPEN_CLOSED_REQUESTED_CHANNEL = 'coc-desktop:browser-view-reopen-closed-requested';
/** main → SPA: a focused page's Ctrl/Cmd+1–9 (`{ viewId, digit }`) or platform-modifier hold (`{ viewId, held }`). */
export const BROWSER_VIEW_TAB_SHORTCUT_CHANNEL = 'coc-desktop:browser-view-tab-shortcut';
/** SPA → main: whether this window's pages forward Ctrl/Cmd+1–9 and modifier holds `(enabled)`. */
export const BROWSER_TAB_SHORTCUTS_SET_CHANNEL = 'coc-desktop:browser-tab-shortcuts-set';
export const BROWSER_VIEW_CLOSED_CHANNEL = 'coc-desktop:browser-view-closed';
export const BROWSER_VIEW_FOCUS_CHANNEL = 'coc-desktop:browser-view-focus';
export const BROWSER_HOST_FOCUS_CHANNEL = 'coc-desktop:browser-host-focus';
/** SPA → main: open a view's current page in the system browser `(viewId)`. */
export const BROWSER_VIEW_OPEN_EXTERNAL_CHANNEL = 'coc-desktop:browser-view-open-external';

export type BrowserEngine = 'electron' | 'webview2' | 'wkwebview';

/** The key that reveals tab-shortcut hints and forms Ctrl/Cmd+1–9: Command on macOS, Control elsewhere. */
export function browserTabShortcutModifierKey(platform: NodeJS.Platform): 'Meta' | 'Control' {
    return platform === 'darwin' ? 'Meta' : 'Control';
}

/**
 * The digit of a Ctrl/Cmd+1–9 tab shortcut (top-row digits, platform modifier only), else null.
 * Shift, Alt/AltGr and the other platform's modifier leave the key with the page.
 */
export function browserTabShortcutDigit(
    input: { code?: string; control: boolean; meta: boolean; alt: boolean; shift: boolean },
    platform: NodeJS.Platform,
): number | null {
    const mac = platform === 'darwin';
    if (input.alt || input.shift || (mac ? !input.meta || input.control : !input.control || input.meta)) return null;
    const match = /^Digit([1-9])$/.exec(input.code ?? '');
    return match ? Number(match[1]) : null;
}
export function isBrowserEngine(value: unknown): value is BrowserEngine {
    return value === 'electron' || value === 'webview2' || value === 'wkwebview';
}

export type BrowserFailureReason =
    | 'unsupported-platform' | 'missing-runtime' | 'native-unavailable'
    | 'profile-locked' | 'startup-failed' | 'runtime-crashed' | 'navigation-failed' | 'cleanup-failed' | 'busy'
    | 'invalid' | 'unsupported' | 'bad-id' | 'bad-session' | 'bad-engine' | 'no-window' | 'not-found'
    | 'not-absolute' | 'not-html' | 'missing' | 'not-file';

/**
 * What a view shows: a web page (`url`, routed to the engine preference) or a
 * local HTML preview (`file`, always the isolated Electron file host).
 */
export type BrowserSourceKind = 'url' | 'file';
/** Source kinds this desktop build can open; exposed as `cocDesktop.browser.sources` for SPA feature detection. */
export const BROWSER_SOURCE_KINDS: readonly BrowserSourceKind[] = ['url', 'file'];

/** What `open` loads. Open-ended: later kinds (e.g. a server-served preview URL) add fields, never reuse `file`. */
export type BrowserSource = { kind: 'url'; url: string } | { kind: 'file'; path: string };

/**
 * Normalize an open request's source. A bare string is a `url` source (the
 * pre-source `open(viewId, url, …)` call shape). Only the `file` kind may load
 * a local file; a `url` source with `file:` is refused later by {@link validateBrowserUrl}.
 */
export function toBrowserSource(source: unknown): BrowserSource | { ok: false; reason: 'invalid' | 'unsupported' } {
    if (typeof source === 'string') { return { kind: 'url', url: source }; }
    if (!source || typeof source !== 'object') { return { ok: false, reason: 'invalid' }; }
    const { kind, url, path } = source as Record<string, unknown>;
    if (kind === 'url') { return typeof url === 'string' ? { kind, url } : { ok: false, reason: 'invalid' }; }
    if (kind === 'file') { return typeof path === 'string' ? { kind, path } : { ok: false, reason: 'invalid' }; }
    return { ok: false, reason: 'unsupported' };
}

export interface BrowserAvailability {
    engine: BrowserEngine;
    available: boolean;
    reason?: BrowserFailureReason;
    message?: string;
}

export interface BrowserPreferences {
    clickOnce?: { enabled: boolean; supported: boolean };
    defaultEngine: BrowserEngine;
    /** Why `defaultEngine` is Electron instead of the saved or platform default. */
    defaultFallback?: string;
    engines: BrowserAvailability[];
    clearing: BrowserEngine[];
    pageZoom: { percent: number; min: number; max: number; step: number };
}

export const BROWSER_PAGE_ZOOM = { min: 50, max: 200, step: 25, default: 100 } as const;

export function isBrowserPageZoom(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value)
        && value >= BROWSER_PAGE_ZOOM.min && value <= BROWSER_PAGE_ZOOM.max
        && (value - BROWSER_PAGE_ZOOM.min) % BROWSER_PAGE_ZOOM.step === 0;
}

export type BrowserOperationResult = { ok: true } | {
    ok: false;
    reason: BrowserFailureReason;
    message?: string;
};

/** Cookie import also reports how many cookies it set, never their names or values. */
export type BrowserCookieImportResult = { ok: true; count: number } | Extract<BrowserOperationResult, { ok: false }>;

/**
 * How the tab's document reached it, as the engine reported it. `secure` needs an engine that
 * rejects invalid certificates without a bypass; HTTPS alone is `https-unverified`.
 */
export type BrowserSiteConnection = 'secure' | 'https-unverified' | 'insecure' | 'certificate-error' | 'failed' | 'loading' | 'local-file' | 'unknown';

/** The certificate the engine verified for a host; times are Unix seconds. */
export interface BrowserSiteCertificate {
    subject: string;
    issuer: string;
    validStart: number;
    validExpiry: number;
}

/** Read-only site facts for one view. Never carries cookie names, values or history. */
export interface BrowserSiteInfo {
    viewId: string;
    engine: BrowserEngine;
    sourceKind: BrowserSourceKind;
    /** The committed document, or the attempted URL while loading or after a failure. */
    url: string;
    host: string;
    connection: BrowserSiteConnection;
    certificate?: BrowserSiteCertificate;
    /** How many cookies the profile sends to `url`; only for a committed web document. */
    cookies: { available: true; count: number } | { available: false; reason: 'not-applicable' | 'unsupported' | 'failed' };
    /** The committed document this describes; a newer commit makes it stale. */
    revision?: number;
}

export type BrowserSiteInfoResult = { ok: true; info: BrowserSiteInfo } | Extract<BrowserOperationResult, { ok: false }>;

/** History / load control actions. */
export type BrowserNavAction = 'back' | 'forward' | 'reload' | 'stop';

export function isBrowserNavAction(action: unknown): action is BrowserNavAction {
    return action === 'back' || action === 'forward' || action === 'reload' || action === 'stop';
}

/** Reply to an open / navigate request. */
export type BrowserOpenResult =
    | { ok: true; engine: BrowserEngine; sourceKind?: BrowserSourceKind; embed?: 'webview'; src?: string; partition?: string }
    | { ok: false; reason: BrowserFailureReason; message?: string; engine?: BrowserEngine };

/** Live navigation snapshot pushed to the SPA. */
export interface BrowserViewState {
    viewId: string;
    engine: BrowserEngine;
    sourceKind?: BrowserSourceKind;
    url: string;
    title: string;
    /** URL/title pair from a successful document, independent of history recording. */
    committedPage?: { url: string; title: string; revision: number };
    /** Current document's site icon as a validated `data:image/...` URL; absent while unknown. */
    favicon?: string;
    canGoBack: boolean;
    canGoForward: boolean;
    loading: boolean;
    /** Chromium's error description for a failed main-frame load. */
    error?: string;
    errorCode?: BrowserFailureReason;
}

export const BROWSER_ADDRESS_MENU_CHANNEL = 'coc-desktop:browser-address-menu';

/** A page asked to open `url` in a new tab; the SPA opens it with the opener's owner. */
export interface BrowserNewTabRequest {
    openerViewId: string;
    /** Main-minted identity for a popup created during human ownership. */
    viewId?: string;
    engine: BrowserEngine;
    url: string;
}

/** Download fallback notice. Managed transfers use the downloads metadata API. */
export interface BrowserDownloadEvent {
    viewId: string;
    /** Safe source label, never a request URL or credentials. */
    url: string;
    ok: boolean;
    error?: string;
}

/** View ids are SPA-chosen opaque keys; keep them short and printable. */
export function isValidBrowserViewId(viewId: unknown): viewId is string {
    return typeof viewId === 'string' && viewId.length > 0 && viewId.length <= 512
        && !/[\u0000-\u001f]/.test(viewId);
}

/** Desktop-local history; only registered SPA main frames may use these channels. */
export const BROWSER_HISTORY_QUERY_CHANNEL = 'coc-desktop:browser-history-query';
export const BROWSER_HISTORY_SUGGEST_CHANNEL = 'coc-desktop:browser-history-suggest';
export const BROWSER_HISTORY_DELETE_CHANNEL = 'coc-desktop:browser-history-delete';
export const BROWSER_HISTORY_CLEAR_CHANNEL = 'coc-desktop:browser-history-clear';
export const BROWSER_HISTORY_RECORDING_CHANNEL = 'coc-desktop:browser-history-recording';
/** Invalidation only, without history data. Query again for committed state/errors. */
export const BROWSER_HISTORY_CHANGED_CHANNEL = 'coc-desktop:browser-history-changed';
export const BROWSER_HISTORY_MOST_VISITED_CHANNEL = 'coc-desktop:browser-history-most-visited';
/** Desktop-local favorites; the same registered SPA main-frame boundary as history. */
export const BROWSER_FAVORITES_QUERY_CHANNEL = 'coc-desktop:browser-favorites-query';
export const BROWSER_FAVORITES_ADD_CHANNEL = 'coc-desktop:browser-favorites-add';
export const BROWSER_FAVORITES_REMOVE_CHANNEL = 'coc-desktop:browser-favorites-remove';
/** Invalidation only, without favorite data. */
export const BROWSER_FAVORITES_CHANGED_CHANNEL = 'coc-desktop:browser-favorites-changed';
