/**
 * CoC Desktop — preload script.
 *
 * Runs in the renderer's isolated context before the SPA loads. The SPA is the
 * unmodified CoC web client served from localhost, so the preload exposes only a
 * tiny bridge: read-only diagnostics plus the find-in-page channel used by the
 * injected find bar (see `find-in-page.ts`). Further privileged IPC channels are
 * added by later acceptance criteria as the main process grows them.
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { DownloadRecord, DownloadAction } from './browser-downloads';
import type { BrowserCommandRequest, BrowserCommandResult } from '@plusplusoneplusplus/coc-shared/coc';
import type { BrowserControlActivityEvent, BrowserNavigationCheckEvent } from './browser-control-command';
import type { BrowserSiteInfoResult } from './browser-view-policy';
import type { ExtensionCanvasGuestState } from './extension-canvas-host';

// The preload runs SANDBOXED (Electron sandboxes preloads by default since v20):
// its `require` can only load the 'electron' builtin, and a relative import —
// which tsc compiles to `require('./find-in-page')` — throws "module not found",
// killing the whole preload and with it every `window.cocDesktop` bridge. So the
// IPC channel names are declared as local literals here instead of imported.
// They must match the exported constants in find-in-page.ts / devtunnel-modal.ts;
// preload.test.ts asserts they stay in sync.
const BROWSER_HISTORY_QUERY_CHANNEL = 'coc-desktop:browser-history-query';
const BROWSER_ADDRESS_MENU_CHANNEL = 'coc-desktop:browser-address-menu';
const BROWSER_CONTROL_SCOPE_CHANNEL = 'coc-desktop:browser-control-scope';
const BROWSER_CONTROL_RETAIN_CHANNEL = 'coc-desktop:browser-control-retain';
const BROWSER_CONTROL_TAKEOVER_CHANNEL = 'coc-desktop:browser-control-takeover';
const BROWSER_CONTROL_TAKEOVER_STATE_CHANNEL = 'coc-desktop:browser-control-takeover-state';
const BROWSER_ANNOTATION_COMMAND_CHANNEL = 'coc-desktop:browser-annotation-command';
const BROWSER_ANNOTATION_EVENT_CHANNEL = 'coc-desktop:browser-annotation-event';
const BROWSER_DEMO_COMMAND_CHANNEL = 'coc-desktop:browser-demo-command';
const BROWSER_DEMO_STATE_CHANNEL = 'coc-desktop:browser-demo-state';
const BROWSER_CONTROL_COMMAND_CHANNEL = 'coc-desktop:browser-control-command';
const BROWSER_CONTROL_CANCEL_CHANNEL = 'coc-desktop:browser-control-cancel';
const BROWSER_CONTROL_RELEASE_FRAMES_CHANNEL = 'coc-desktop:browser-control-release-frames';
const BROWSER_CONTROL_REMOVE_CURSORS_CHANNEL = 'coc-desktop:browser-control-remove-cursors';
const BROWSER_CONTROL_REVEAL_CHANNEL = 'coc-desktop:browser-control-reveal';
const BROWSER_CONTROL_FOCUSED_CHANNEL = 'coc-desktop:browser-control-focused';
const BROWSER_CONTROL_ACTIVITY_CHANNEL = 'coc-desktop:browser-control-activity';
const BROWSER_CONTROL_FINISH_CHANNEL = 'coc-desktop:browser-control-finish';
const BROWSER_CONTROL_STOP_CHANNEL = 'coc-desktop:browser-control-stop';
const BROWSER_CONTROL_VISIBLE_CHANNEL = 'coc-desktop:browser-control-visible';
const BROWSER_CONTROL_NAVIGATION_CHECK_CHANNEL = 'coc-desktop:browser-control-navigation-check';
const BROWSER_CONTROL_NAVIGATION_DECISION_CHANNEL = 'coc-desktop:browser-control-navigation-decision';
const BROWSER_HISTORY_SUGGEST_CHANNEL = 'coc-desktop:browser-history-suggest';
const BROWSER_HISTORY_DELETE_CHANNEL = 'coc-desktop:browser-history-delete';
const BROWSER_HISTORY_CLEAR_CHANNEL = 'coc-desktop:browser-history-clear';
const BROWSER_HISTORY_RECORDING_CHANNEL = 'coc-desktop:browser-history-recording';
const DOWNLOADS_QUERY_CHANNEL = 'coc-desktop:browser-downloads-query';
const DOWNLOADS_ACTION_CHANNEL = 'coc-desktop:browser-downloads-action';
const DOWNLOADS_CHANGED_CHANNEL = 'coc-desktop:browser-downloads-changed';
const BROWSER_HISTORY_CHANGED_CHANNEL = 'coc-desktop:browser-history-changed';
const BROWSER_HISTORY_MOST_VISITED_CHANNEL = 'coc-desktop:browser-history-most-visited';
const BROWSER_FAVORITES_QUERY_CHANNEL = 'coc-desktop:browser-favorites-query';
const BROWSER_FAVORITES_ADD_CHANNEL = 'coc-desktop:browser-favorites-add';
const BROWSER_FAVORITES_REMOVE_CHANNEL = 'coc-desktop:browser-favorites-remove';
const BROWSER_FAVORITES_CHANGED_CHANNEL = 'coc-desktop:browser-favorites-changed';
const FIND_IN_PAGE_CHANNEL = 'coc-desktop:find-in-page';
const STOP_FIND_IN_PAGE_CHANNEL = 'coc-desktop:stop-find-in-page';
const FIND_RESULT_CHANNEL = 'coc-desktop:find-result';
const OPEN_FIND_BAR_CHANNEL = 'coc-desktop:open-find-bar';
const SET_LANGUAGE_CHANNEL = 'coc-desktop:set-language';
const SET_THEME_SOURCE_CHANNEL = 'coc-desktop:set-theme-source';
const CLOSE_FIND_BAR_CHANNEL = 'coc-desktop:close-find-bar';
const DEVTUNNEL_MODAL_SUBMIT_CHANNEL = 'coc-desktop:devtunnel-modal-submit';
const DEVTUNNEL_MODAL_CANCEL_CHANNEL = 'coc-desktop:devtunnel-modal-cancel';
const REPORT_ISSUE_SUBMIT_CHANNEL = 'coc-desktop:report-issue-submit';
const REPORT_ISSUE_CANCEL_CHANNEL = 'coc-desktop:report-issue-cancel';
const SCREENSHOT_OVERLAY_INIT_CHANNEL = 'coc-desktop:screenshot-overlay-init';
const SCREENSHOT_CROP_CHANNEL = 'coc-desktop:screenshot-crop';
const SCREENSHOT_CANCEL_CHANNEL = 'coc-desktop:screenshot-cancel';
const SCREENSHOT_ANNOTATE_INIT_CHANNEL = 'coc-desktop:screenshot-annotate-init';
const SCREENSHOT_ANNOTATE_DONE_CHANNEL = 'coc-desktop:screenshot-annotate-done';
const SCREENSHOT_ANNOTATE_CANCEL_CHANNEL = 'coc-desktop:screenshot-annotate-cancel';
const SCREENSHOT_ANNOTATE_SAVE_CHANNEL = 'coc-desktop:screenshot-annotate-save';
const SCREENSHOT_ATTACH_CHANNEL = 'coc-desktop:screenshot-attach';
const POPOUT_NAV_CHANNEL = 'coc-desktop:popout-nav';
const POPOUT_NAVIGATE_CHANNEL = 'coc-desktop:popout-navigate';
const POPOUT_OPEN_EXTERNAL_CHANNEL = 'coc-desktop:popout-open-external';
const POPOUT_COPY_URL_CHANNEL = 'coc-desktop:popout-copy-url';
const POPOUT_STATE_CHANNEL = 'coc-desktop:popout-state';
const MENU_COPY_CHANNEL = 'coc-desktop:menu-copy';
const MENU_COPY_HANDLED_CHANNEL = 'coc-desktop:menu-copy-handled';
const HTML_PAGE_VIEW_PREFIX = 'html-page:';
const HTML_PAGE_SESSION_KEY = 'html-page';
const EXTENSION_CANVAS_OPEN_CHANNEL = 'coc-desktop:extension-canvas-open';
const EXTENSION_CANVAS_ADOPT_CHANNEL = 'coc-desktop:extension-canvas-adopt';
const EXTENSION_CANVAS_CLOSE_CHANNEL = 'coc-desktop:extension-canvas-close';
const EXTENSION_CANVAS_STATE_CHANNEL = 'coc-desktop:extension-canvas-state';
const BROWSER_VIEW_OPEN_CHANNEL = 'coc-desktop:browser-view-open';
const BROWSER_VIEW_ADOPT_CHANNEL = 'coc-desktop:browser-view-adopt';
const BROWSER_VIEW_NAVIGATE_CHANNEL = 'coc-desktop:browser-view-navigate';
const BROWSER_VIEW_NAV_CHANNEL = 'coc-desktop:browser-view-nav';
const BROWSER_VIEW_SET_BOUNDS_CHANNEL = 'coc-desktop:browser-view-set-bounds';
const BROWSER_VIEW_HIDE_CHANNEL = 'coc-desktop:browser-view-hide';
const BROWSER_VIEW_CLOSE_CHANNEL = 'coc-desktop:browser-view-close';
const BROWSER_OPEN_EXTERNAL_CHANNEL = 'coc-desktop:browser-open-external';
const BROWSER_VIEW_STATE_CHANNEL = 'coc-desktop:browser-view-state';
const BROWSER_VIEW_NEW_TAB_CHANNEL = 'coc-desktop:browser-view-new-tab';
const BROWSER_VIEW_DOWNLOAD_CHANNEL = 'coc-desktop:browser-view-download';
const BROWSER_PREFERENCES_GET_CHANNEL = 'coc-desktop:browser-preferences-get';
const BROWSER_PREFERENCES_SET_CHANNEL = 'coc-desktop:browser-preferences-set';
const BROWSER_PAGE_ZOOM_SET_CHANNEL = 'coc-desktop:browser-page-zoom-set';
const BROWSER_CLICKONCE_SET_CHANNEL = 'coc-desktop:browser-clickonce-set';
const BROWSER_PREFERENCES_CHANGED_CHANNEL = 'coc-desktop:browser-preferences-changed';
const BROWSER_SHARE_SIGN_IN_CHANNEL = 'coc-desktop:browser-share-sign-in';
const BROWSER_IMPORT_COOKIES_CHANNEL = 'coc-desktop:browser-import-cookies';
const BROWSER_SITE_INFO_CHANNEL = 'coc-desktop:browser-site-info';
const BROWSER_CLEAR_DATA_CHANNEL = 'coc-desktop:browser-clear-data';
const BROWSER_VIEW_CLOSE_REQUESTED_CHANNEL = 'coc-desktop:browser-view-close-requested';
const BROWSER_VIEW_FOCUS_ADDRESS_REQUESTED_CHANNEL = 'coc-desktop:browser-view-focus-address-requested';
const BROWSER_VIEW_OPEN_MENU_REQUESTED_CHANNEL = 'coc-desktop:browser-view-open-menu-requested';
const BROWSER_VIEW_REOPEN_CLOSED_REQUESTED_CHANNEL = 'coc-desktop:browser-view-reopen-closed-requested';
const BROWSER_VIEW_TAB_SHORTCUT_CHANNEL = 'coc-desktop:browser-view-tab-shortcut';
const BROWSER_TAB_SHORTCUTS_SET_CHANNEL = 'coc-desktop:browser-tab-shortcuts-set';
const BROWSER_VIEW_CLOSED_CHANNEL = 'coc-desktop:browser-view-closed';
const BROWSER_VIEW_FOCUS_CHANNEL = 'coc-desktop:browser-view-focus';
const BROWSER_HOST_FOCUS_CHANNEL = 'coc-desktop:browser-host-focus';
const BROWSER_VIEW_OPEN_EXTERNAL_CHANNEL = 'coc-desktop:browser-view-open-external';
const EXECUTABLE_PATHS_GET_CHANNEL = 'coc-desktop:executable-paths-get';
const EXECUTABLE_PATHS_SET_CHANNEL = 'coc-desktop:executable-paths-set';
const BROWSER_SOURCE_KINDS = ['url', 'file'] as const;

// Chromium's DOM focus does not release the separate WebView2 process's native focus.
if (typeof document !== 'undefined') {
    const focusHost = (event: Event) => {
        if ((event.target as Element | null)?.closest?.('webview')) { return; }
        ipcRenderer.send(BROWSER_HOST_FOCUS_CHANNEL);
    };
    document.addEventListener('pointerdown', focusHost, true);
    document.addEventListener('focusin', focusHost, true);
}

/** Shape of an Electron `found-in-page` result, as relayed to the renderer. */
interface FindResult {
    activeMatchOrdinal: number;
    matches: number;
}

/** Payload the main process pushes to the capture overlay (see screenshot-capture.ts). */
interface OverlayInitPayload {
    imageDataUrl: string;
    width: number;
    height: number;
}

/** A crop rectangle sent from the overlay to the main process. */
interface CropRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** Payload the main process pushes to the annotation editor (see screenshot-capture.ts). */
interface AnnotateInitPayload {
    imageDataUrl: string;
    width: number;
    height: number;
}

/** Navigation snapshot the main process pushes to a pop-out's chrome bar. */
interface PopOutState {
    url: string;
    canGoBack: boolean;
    canGoForward: boolean;
    loading: boolean;
}

/** Reply to `htmlPage.open` (mirrors `HtmlPageOpenResult` in html-page-policy.ts). */
type HtmlPageOpenResult = { ok: true; embed?: 'webview'; src?: string; partition?: string } | { ok: false; reason: string };

/** Load status of a page tab (mirrors `HtmlPageLoadState` in html-page-policy.ts). */
interface HtmlPageLoadState {
    pageId: string;
    status: 'loading' | 'loaded' | 'failed';
    url?: string;
    error?: string;
}

/** Placeholder rect in SPA CSS px, straight from `getBoundingClientRect()`. */
interface HtmlPageRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** Reply to `browser.open` / `browser.navigate` (mirrors `BrowserOpenResult` in browser-view-policy.ts). */
type BrowserEngine = 'electron' | 'webview2' | 'wkwebview';
type BrowserSourceKind = typeof BROWSER_SOURCE_KINDS[number];
type BrowserOpenResult = { ok: true; engine: BrowserEngine; sourceKind?: BrowserSourceKind; embed?: 'webview'; src?: string; partition?: string } | { ok: false; reason: string; message?: string; engine?: BrowserEngine };
type BrowserOperationResult = { ok: true } | { ok: false; reason: string; message?: string };
type BrowserCookieImportResult = { ok: true; count: number } | { ok: false; reason: string; message?: string };
/** What `browser.open` loads (mirrors `BrowserSource`); a bare string is a `url` source. */
type BrowserSource = { kind: 'url'; url: string } | { kind: 'file'; path: string };
interface BrowserPreferences {
    clickOnce?: { enabled: boolean; supported: boolean };
    defaultEngine: BrowserEngine;
    defaultFallback?: string;
    engines: { engine: BrowserEngine; available: boolean; reason?: string; message?: string }[];
    clearing: BrowserEngine[];
    pageZoom: { percent: number; min: number; max: number; step: number };
}

/** Live navigation snapshot of a browser tab (mirrors `BrowserViewState`). */
interface BrowserViewState {
    viewId: string;
    engine: BrowserEngine;
    sourceKind?: BrowserSourceKind;
    url: string;
    title: string;
    committedPage?: { url: string; title: string; revision: number };
    favicon?: string;
    canGoBack: boolean;
    canGoForward: boolean;
    loading: boolean;
    error?: string;
    errorCode?: string;
}

/** A page asked to open a new tab (mirrors `BrowserNewTabRequest`). */
interface BrowserNewTabRequest {
    openerViewId: string;
    /** Main-minted identity for a popup created during human ownership. */
    viewId?: string;
    engine: BrowserEngine;
    url: string;
}

/** Download handed to the system browser (mirrors `BrowserDownloadEvent`). */
interface BrowserDownloadEvent {
    viewId: string;
    url: string;
    ok: boolean;
    error?: string;
}

const HTML_PAGE_OPEN_REASONS = ['invalid', 'not-absolute', 'not-html', 'missing', 'not-file', 'bad-id'];

/** Mirrors `toHtmlPageOpenResult` in html-page-policy.ts. */
function toHtmlPageOpenResult(result: BrowserOpenResult): HtmlPageOpenResult {
    if (result.ok) { return { ok: true, ...(result.embed ? { embed: result.embed, src: result.src, partition: result.partition } : {}) }; }
    return { ok: false, reason: HTML_PAGE_OPEN_REASONS.includes(result.reason) ? result.reason : 'no-window' };
}

/** Mirrors `toHtmlPageLoadState` in html-page-policy.ts. */
function toHtmlPageLoadState(pageId: string, state: BrowserViewState): HtmlPageLoadState {
    const status = state.error ? 'failed' : state.loading ? 'loading' : 'loaded';
    return { pageId, status, url: state.url || undefined, ...(state.error ? { error: state.error } : {}) };
}

/** Subscribe `callback` to a main → SPA channel; returns the unsubscribe function. */
function subscribe<T>(channel: string, callback: (payload: T) => void): () => void {
    const listener = (_event: unknown, payload: T) => callback(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
}

/**
 * Browser tab bridge (see browser-view-host.ts). The SPA picks an opaque
 * `viewId` per tab and opens it with a source — `{ kind: 'url', url }`
 * (http(s), or a bare URL string) or `{ kind: 'file', path }` (a local
 * `.html`/`.htm` preview, always in the isolated Electron file host) — and
 * the tab's concrete owner `sessionKey`. `sources` lists the supported
 * source kinds so the SPA can feature-detect file previews. Sign-ins persist
 * installation-wide in separate engine profiles. It keeps the view over its placeholder with `setBounds` (null
 * hides it) / `hide`, drives history with `nav`, and tears it down with
 * `close`. `onState` streams url/title/history/loading/error, `onNewTab`
 * asks the SPA to open a new-window link as another tab, and `onDownload`
 * reports downloads handed to the system browser.
 */
interface BrowserHistoryEntry { url: string; title: string; lastVisited: number; visitCount: number }
type BrowserHistoryFailure = { ok: false; reason: string; message?: string };
type BrowserHistoryResult = { ok: true } | BrowserHistoryFailure;
type BrowserHistoryQueryResult = { ok: true; entries: BrowserHistoryEntry[]; total: number; recording: boolean; storageError: string | null } | BrowserHistoryFailure;
type BrowserHistorySuggestResult = { ok: true; entries: (BrowserHistoryEntry & { completion: string | null })[]; total: number; recording: boolean; storageError: string | null } | BrowserHistoryFailure;
type BrowserMostVisitedResult = { ok: true; sites: (BrowserHistoryEntry & { domain: string })[]; recording: boolean; storageError: string | null } | BrowserHistoryFailure;
type BrowserFavoritesResult = { ok: true; favorites: { url: string; title: string; added: number }[]; storageError: string | null } | BrowserHistoryFailure;

const browser = {
    showAddressMenu: (hasSelection: boolean): Promise<BrowserOperationResult> =>
        ipcRenderer.invoke(BROWSER_ADDRESS_MENU_CHANNEL, hasSelection),
    control: {
        framesSupported: true,
        richPasteSupported: true,
        humanTakeoverSupported: true,
        takeover: (identity: import('@plusplusoneplusplus/coc-shared/coc').BrowserTakeoverState, action: 'take' | 'return' | 'stop', note?: string): Promise<void> => ipcRenderer.invoke(BROWSER_CONTROL_TAKEOVER_CHANNEL, identity, action, note),
        setTakeoverPolicy: (routingRef: string, enabled: boolean): Promise<void> => ipcRenderer.invoke(BROWSER_CONTROL_TAKEOVER_CHANNEL, { routingRef }, 'policy', enabled),
        onTakeover: (callback: (state: import('@plusplusoneplusplus/coc-shared/coc').BrowserTakeoverState) => void) => subscribe(BROWSER_CONTROL_TAKEOVER_STATE_CHANNEL, callback),
        bindScope: (workspaceId: string | null, sessionKey: string | null): Promise<{ ownerId: number }> =>
            ipcRenderer.invoke(BROWSER_CONTROL_SCOPE_CHANNEL, workspaceId, sessionKey),
        /** Keep a background workspace scope controllable while another one is selected; `null` drops it. */
        retainScope: (sessionKey: string, workspaceId: string | null): Promise<void> =>
            ipcRenderer.invoke(BROWSER_CONTROL_RETAIN_CHANNEL, sessionKey, workspaceId),
        /** `placement` (window-local): `hiddenTargets` runs hidden foreground targets unseen; `watch` shows the target. */
        execute: (request: BrowserCommandRequest, routingRef?: string, placement?: { hiddenTargets?: boolean; watch?: boolean }): Promise<BrowserCommandResult> =>
            placement !== undefined ? ipcRenderer.invoke(BROWSER_CONTROL_COMMAND_CHANNEL, request, routingRef, placement)
                : routingRef === undefined ? ipcRenderer.invoke(BROWSER_CONTROL_COMMAND_CHANNEL, request)
                    : ipcRenderer.invoke(BROWSER_CONTROL_COMMAND_CHANNEL, request, routingRef),
        cancel: (id: string): void => ipcRenderer.send(BROWSER_CONTROL_CANCEL_CHANNEL, id),
        releaseFrames: (routingRef: string): Promise<void> => ipcRenderer.invoke(BROWSER_CONTROL_RELEASE_FRAMES_CHANNEL, routingRef),
        /** The cursor setting turned off: remove the AI cursor from this window's views in the scope now. */
        removeCursors: (routingRef: string): Promise<void> => ipcRenderer.invoke(BROWSER_CONTROL_REMOVE_CURSORS_CHANNEL, routingRef),
        finish: (turnId?: string, routingRef?: string): void => ipcRenderer.send(BROWSER_CONTROL_FINISH_CHANNEL, turnId, routingRef),
        setVisible: (visible: boolean, routingRef: string): void => ipcRenderer.send(BROWSER_CONTROL_VISIBLE_CHANNEL, visible, routingRef),
        onActivity: (callback: (event: BrowserControlActivityEvent) => void) => subscribe(BROWSER_CONTROL_ACTIVITY_CHANNEL, callback),
        onStop: (callback: (event: BrowserControlActivityEvent) => void) => subscribe(BROWSER_CONTROL_STOP_CHANNEL, callback),
        /** Agent-driven top-level navigations held during an active turn until the server decides. */
        onNavigationCheck: (callback: (event: BrowserNavigationCheckEvent) => void) => subscribe(BROWSER_CONTROL_NAVIGATION_CHECK_CHANNEL, callback),
        decideNavigation: (checkId: string, allow: boolean): void => ipcRenderer.send(BROWSER_CONTROL_NAVIGATION_DECISION_CHANNEL, checkId, allow),
        onFocused: (callback: () => void) => {
            const listener = () => callback();
            ipcRenderer.on(BROWSER_CONTROL_FOCUSED_CHANNEL, listener);
            return () => ipcRenderer.removeListener(BROWSER_CONTROL_FOCUSED_CHANNEL, listener);
        },
        onReveal: (callback: (event: { workspaceId: string; processId: string; turnId?: string; viewId: string; url?: string; routingRef?: string; routingOwnerId?: number }) => void) => {
            const listener = (_event: unknown, payload: { workspaceId: string; processId: string; turnId?: string; viewId: string; url?: string; routingRef?: string; routingOwnerId?: number }) => callback(payload);
            ipcRenderer.on(BROWSER_CONTROL_REVEAL_CHANNEL, listener);
            return () => ipcRenderer.removeListener(BROWSER_CONTROL_REVEAL_CHANNEL, listener);
        },
    },
    /** Owner-bound annotation; requestId must be fresh for every mode entry. */
    annotation: {
        supported: true,
        start: (identity: import('./browser-annotation-bridge').BrowserAnnotationIdentity): Promise<boolean> =>
            ipcRenderer.invoke(BROWSER_ANNOTATION_COMMAND_CHANNEL, { ...identity, action: 'start' }),
        stop: (identity: import('./browser-annotation-bridge').BrowserAnnotationIdentity): Promise<void> =>
            ipcRenderer.invoke(BROWSER_ANNOTATION_COMMAND_CHANNEL, { ...identity, action: 'stop' }),
        remove: (identity: import('./browser-annotation-bridge').BrowserAnnotationIdentity, id: string): Promise<void> =>
            ipcRenderer.invoke(BROWSER_ANNOTATION_COMMAND_CHANNEL, { ...identity, action: 'remove', id }),
        setEnabled: (sessionKey: string, enabled: boolean): Promise<void> =>
            ipcRenderer.invoke(BROWSER_ANNOTATION_COMMAND_CHANNEL, { action: 'policy', sessionKey, enabled }),
        showPins: (viewId: string, sessionKey: string, command: import('@plusplusoneplusplus/coc-shared/coc').BrowserPinsCommand):
            Promise<import('@plusplusoneplusplus/coc-shared/coc').BrowserPinsReport> =>
            ipcRenderer.invoke(BROWSER_ANNOTATION_COMMAND_CHANNEL, { action: 'pins', viewId, sessionKey, command }),
        onEvent: (callback: (event: import('./browser-annotation-bridge').BrowserAnnotationNotification) => void) =>
            subscribe(BROWSER_ANNOTATION_EVENT_CHANNEL, callback),
    },
    /**
     * Task-demonstration recording. Commands are owner-checked in main and fail as values;
     * `onState` carries counts and tab ids only, `draft`/`stop` return the redacted step list.
     */
    demo: {
        supported: true,
        command: (command: import('./browser-demo-recorder').BrowserDemoCommand): Promise<import('./browser-demo-recorder').BrowserDemoCommandResult> =>
            ipcRenderer.invoke(BROWSER_DEMO_COMMAND_CHANNEL, command),
        onState: (callback: (state: import('./browser-demo-recorder').BrowserDemoState) => void) => subscribe(BROWSER_DEMO_STATE_CHANNEL, callback),
    },
    downloads: {
        query: (): Promise<{ ok: true; entries: DownloadRecord[]; storageError: string | null; engines: Record<string, { managed: boolean; message: string }> } | BrowserHistoryFailure> => ipcRenderer.invoke(DOWNLOADS_QUERY_CHANNEL),
        action: (id: string | null, action: DownloadAction): Promise<BrowserHistoryResult> => ipcRenderer.invoke(DOWNLOADS_ACTION_CHANNEL, id, action),
        onChanged: (callback: () => void): (() => void) => {
            const listener = () => callback();
            ipcRenderer.on(DOWNLOADS_CHANGED_CHANNEL, listener);
            return () => ipcRenderer.removeListener(DOWNLOADS_CHANGED_CHANNEL, listener);
        },
    },
    history: {
        suggest: (search = ''): Promise<BrowserHistorySuggestResult> => ipcRenderer.invoke(BROWSER_HISTORY_SUGGEST_CHANNEL, search),
        query: (search = '', offset = 0, limit = 50): Promise<BrowserHistoryQueryResult> =>
            ipcRenderer.invoke(BROWSER_HISTORY_QUERY_CHANNEL, search, offset, limit),
        delete: (url: string): Promise<BrowserHistoryResult> => ipcRenderer.invoke(BROWSER_HISTORY_DELETE_CHANNEL, url),
        clear: (): Promise<BrowserHistoryResult> => ipcRenderer.invoke(BROWSER_HISTORY_CLEAR_CHANNEL),
        setRecording: (recording: boolean): Promise<BrowserHistoryResult> => ipcRenderer.invoke(BROWSER_HISTORY_RECORDING_CHANNEL, recording),
        mostVisited: (): Promise<BrowserMostVisitedResult> => ipcRenderer.invoke(BROWSER_HISTORY_MOST_VISITED_CHANNEL),
        onChanged: (callback: () => void) => subscribe(BROWSER_HISTORY_CHANGED_CHANNEL, callback),
    },
    /** Installation-wide favorites; history clearing and recording pause keep them. */
    favorites: {
        list: (): Promise<BrowserFavoritesResult> => ipcRenderer.invoke(BROWSER_FAVORITES_QUERY_CHANNEL),
        add: (url: string, title: string): Promise<BrowserHistoryResult> => ipcRenderer.invoke(BROWSER_FAVORITES_ADD_CHANNEL, url, title),
        remove: (url: string): Promise<BrowserHistoryResult> => ipcRenderer.invoke(BROWSER_FAVORITES_REMOVE_CHANNEL, url),
        onChanged: (callback: () => void) => subscribe(BROWSER_FAVORITES_CHANGED_CHANNEL, callback),
    },
    sources: BROWSER_SOURCE_KINDS,
    importCookies: (viewId: string | null, domain: string, cookies: string, engine?: BrowserEngine): Promise<BrowserCookieImportResult> =>
        ipcRenderer.invoke(BROWSER_IMPORT_COOKIES_CHANNEL, viewId, domain, cookies, engine),
    shareSignIn: (viewId: string, sessionKey: string, serverName: string): Promise<unknown> =>
        ipcRenderer.invoke(BROWSER_SHARE_SIGN_IN_CHANNEL, viewId, sessionKey, serverName),
    siteInfo: (viewId: string, sessionKey: string): Promise<BrowserSiteInfoResult> =>
        ipcRenderer.invoke(BROWSER_SITE_INFO_CHANNEL, viewId, sessionKey),
    open: (viewId: string, source: BrowserSource | string, sessionKey: string, relatedEngine?: BrowserEngine): Promise<BrowserOpenResult> =>
        ipcRenderer.invoke(BROWSER_VIEW_OPEN_CHANNEL, viewId, source, sessionKey, relatedEngine),
    adopt: (viewId: string, guestId: number): Promise<BrowserOperationResult> =>
        ipcRenderer.invoke(BROWSER_VIEW_ADOPT_CHANNEL, viewId, guestId),
    navigate: (viewId: string, url: string): Promise<BrowserOpenResult> =>
        ipcRenderer.invoke(BROWSER_VIEW_NAVIGATE_CHANNEL, viewId, url),
    nav: (viewId: string, action: 'back' | 'forward' | 'reload' | 'stop') =>
        ipcRenderer.send(BROWSER_VIEW_NAV_CHANNEL, viewId, action),
    setBounds: (viewId: string, rect: HtmlPageRect | null) =>
        ipcRenderer.send(BROWSER_VIEW_SET_BOUNDS_CHANNEL, viewId, rect),
    hide: (viewId: string) => ipcRenderer.send(BROWSER_VIEW_HIDE_CHANNEL, viewId),
    close: (viewId: string) => ipcRenderer.send(BROWSER_VIEW_CLOSE_CHANNEL, viewId),
    focus: (viewId: string) => ipcRenderer.send(BROWSER_VIEW_FOCUS_CHANNEL, viewId),
    openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke(BROWSER_OPEN_EXTERNAL_CHANNEL, url),
    /** Open the view's current page in the system browser (http(s) pages, or the previewed `file:` page). */
    openViewExternal: (viewId: string) => ipcRenderer.send(BROWSER_VIEW_OPEN_EXTERNAL_CHANNEL, viewId),
    onState: (callback: (state: BrowserViewState) => void) => subscribe(BROWSER_VIEW_STATE_CHANNEL, callback),
    onNewTab: (callback: (request: BrowserNewTabRequest) => void) =>
        subscribe(BROWSER_VIEW_NEW_TAB_CHANNEL, callback),
    onDownload: (callback: (event: BrowserDownloadEvent) => void) =>
        subscribe(BROWSER_VIEW_DOWNLOAD_CHANNEL, callback),
    getPreferences: (): Promise<BrowserPreferences> => ipcRenderer.invoke(BROWSER_PREFERENCES_GET_CHANNEL),
    setClickOnce: (enabled: boolean): Promise<BrowserOperationResult> => ipcRenderer.invoke(BROWSER_CLICKONCE_SET_CHANNEL, enabled),
    setPageZoom: (percent: number): Promise<BrowserOperationResult> => ipcRenderer.invoke(BROWSER_PAGE_ZOOM_SET_CHANNEL, percent),
    setDefaultEngine: (engine: BrowserEngine): Promise<{ ok: boolean; reason?: string; message?: string }> =>
        ipcRenderer.invoke(BROWSER_PREFERENCES_SET_CHANNEL, engine),
    clearData: (engine: BrowserEngine): Promise<{ ok: boolean; reason?: string; message?: string }> =>
        ipcRenderer.invoke(BROWSER_CLEAR_DATA_CHANNEL, engine),
    onPreferencesChanged: (callback: () => void) => subscribe(BROWSER_PREFERENCES_CHANGED_CHANNEL, callback),
    onFocusAddressRequested: (callback: (event: { viewId: string }) => void) => subscribe(BROWSER_VIEW_FOCUS_ADDRESS_REQUESTED_CHANNEL, callback),
    onOpenMenuRequested: (callback: (event: { viewId: string }) => void) => subscribe(BROWSER_VIEW_OPEN_MENU_REQUESTED_CHANNEL, callback),
    onCloseRequested: (callback: (event: { viewId: string }) => void) => subscribe(BROWSER_VIEW_CLOSE_REQUESTED_CHANNEL, callback),
    onReopenClosedRequested: (callback: (event: { viewId: string }) => void) => subscribe(BROWSER_VIEW_REOPEN_CLOSED_REQUESTED_CHANNEL, callback),
    /** Pages forward Ctrl/Cmd+1–9 and modifier holds only after the SPA enables it for this window. */
    setTabShortcuts: (enabled: boolean) => ipcRenderer.send(BROWSER_TAB_SHORTCUTS_SET_CHANNEL, enabled),
    onTabShortcut: (callback: (event: { viewId: string; digit?: number; held?: boolean }) => void) => subscribe(BROWSER_VIEW_TAB_SHORTCUT_CHANNEL, callback),
    onClosed: (callback: (event: { viewId: string; engine: BrowserEngine }) => void) => subscribe(BROWSER_VIEW_CLOSED_CHANNEL, callback),
};

const api = {
    /** Identifies the host so the SPA can tell it is running inside the desktop shell. */
    isDesktop: true,
    getAppVersion: (): Promise<string> => ipcRenderer.invoke('coc-desktop:app-version'),
    /** OS platform string (e.g. "darwin", "win32", "linux") so the SPA can apply
     *  platform-specific layout adjustments such as the macOS traffic-light inset. */
    platform: process.platform as string,
    /**
     * Installation-wide executable search paths for the server this app starts.
     * `set(null)` restores the OS defaults. Saved changes apply on the next app start.
     */
    executablePaths: {
        get: (): Promise<unknown> => ipcRenderer.invoke(EXECUTABLE_PATHS_GET_CHANNEL),
        set: (paths: string[] | null): Promise<unknown> => ipcRenderer.invoke(EXECUTABLE_PATHS_SET_CHANNEL, paths),
    },
    versions: {
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
    },
    /**
     * Absolute on-disk path of a `File` pulled off a drag-and-drop
     * `DataTransfer`, so the SPA composer can turn an OS file drop into a
     * backticked path insertion. Electron 32 removed the old `File.path`
     * property, so `webUtils.getPathForFile` is the only way to recover it —
     * and it works right here in the preload, no IPC round-trip needed.
     *
     * Returns null when the File did not come from disk (a synthesized Blob,
     * a paste of image bytes) so callers can skip it instead of inserting an
     * empty path.
     */
    getPathForFile: (file: File): string | null => {
        try {
            const filePath = webUtils.getPathForFile(file);
            return filePath ? filePath : null;
        } catch {
            return null;
        }
    },
    /**
     * Tell the main process which theme the app shows ('system' for Auto), so
     * `prefers-color-scheme` in guest pages (extension canvases) matches it.
     */
    setLanguage: (language: string): void => ipcRenderer.send(SET_LANGUAGE_CHANNEL, language),
    setThemeSource: (source: 'system' | 'light' | 'dark'): void => ipcRenderer.send(SET_THEME_SOURCE_CHANNEL, source),
    /**
     * Find-in-page bridge, used from two renderers: the SPA page calls
     * `openBar` (its injected Ctrl+F listener), while the find-bar
     * WebContentsView page uses `query` / `stop` / `onResult` / `closeBar`.
     * The main process routes each request by sender (see find-bar-host.ts).
     */
    find: {
        query: (text: string, options: { forward?: boolean; findNext?: boolean }) =>
            ipcRenderer.send(FIND_IN_PAGE_CHANNEL, text, options),
        stop: () => ipcRenderer.send(STOP_FIND_IN_PAGE_CHANNEL),
        onResult: (callback: (result: FindResult) => void) => {
            const listener = (_event: unknown, result: FindResult) => callback(result);
            ipcRenderer.on(FIND_RESULT_CHANNEL, listener);
            return () => ipcRenderer.removeListener(FIND_RESULT_CHANNEL, listener);
        },
        openBar: () => ipcRenderer.send(OPEN_FIND_BAR_CHANNEL),
        closeBar: () => ipcRenderer.send(CLOSE_FIND_BAR_CHANNEL),
    },
    /**
     * Configure… modal bridge (Windows-only Dev Tunnel feature, AC-01). The modal
     * document (see `devtunnel-modal.ts`) calls `submit(id)` to save a new tunnel
     * ID or `cancel()` to dismiss; the main process persists the ID and reconfigures
     * the host. Only the tunnel ID crosses the bridge — never any credential.
     */
    devtunnelModal: {
        submit: (tunnelId: string) => ipcRenderer.send(DEVTUNNEL_MODAL_SUBMIT_CHANNEL, tunnelId),
        cancel: () => ipcRenderer.send(DEVTUNNEL_MODAL_CANCEL_CHANNEL),
    },
    /**
     * Report an Issue… modal bridge (see `report-issue.ts`). The modal document
     * calls `submit(title, description)` with both fields already trimmed, or
     * `cancel()` to dismiss. The main process builds the prefilled GitHub URL and
     * opens it in the default browser — nothing is uploaded from here, and no
     * credential ever crosses this bridge.
     */
    reportIssue: {
        submit: (title: string, description: string) =>
            ipcRenderer.send(REPORT_ISSUE_SUBMIT_CHANNEL, title, description),
        cancel: () => ipcRenderer.send(REPORT_ISSUE_CANCEL_CHANNEL),
    },
    /**
     * Screenshot capture + annotate bridge (see screenshot-capture.ts), used from
     * two renderers. The fullscreen capture overlay uses `onOverlayInit` to receive
     * the frozen shot, then `crop`/`cancel` to report the selected region or dismiss
     * the flow. The annotation editor window (AC-03) uses `onAnnotateInit` to receive
     * the cropped image, then `done` (flattened PNG data URL) / `cancelAnnotate`,
     * plus `saveAnnotate` for an on-demand Save-As that leaves the editor open.
     * The SPA (main CoC window) uses `onScreenshotAttach` to receive a finished
     * screenshot pushed from the main process (AC-04 chat-attach sink) and add it
     * to the active chat draft. The main process routes each request by sender
     * (see screenshot-capture-host.ts).
     */
    screenshot: {
        onOverlayInit: (callback: (payload: OverlayInitPayload) => void) => {
            const listener = (_event: unknown, payload: OverlayInitPayload) => callback(payload);
            ipcRenderer.on(SCREENSHOT_OVERLAY_INIT_CHANNEL, listener);
            return () => ipcRenderer.removeListener(SCREENSHOT_OVERLAY_INIT_CHANNEL, listener);
        },
        crop: (rect: CropRect) => ipcRenderer.send(SCREENSHOT_CROP_CHANNEL, rect),
        cancel: () => ipcRenderer.send(SCREENSHOT_CANCEL_CHANNEL),
        onAnnotateInit: (callback: (payload: AnnotateInitPayload) => void) => {
            const listener = (_event: unknown, payload: AnnotateInitPayload) => callback(payload);
            ipcRenderer.on(SCREENSHOT_ANNOTATE_INIT_CHANNEL, listener);
            return () => ipcRenderer.removeListener(SCREENSHOT_ANNOTATE_INIT_CHANNEL, listener);
        },
        done: (pngDataUrl: string) => ipcRenderer.send(SCREENSHOT_ANNOTATE_DONE_CHANNEL, pngDataUrl),
        cancelAnnotate: () => ipcRenderer.send(SCREENSHOT_ANNOTATE_CANCEL_CHANNEL),
        saveAnnotate: (pngDataUrl: string) =>
            ipcRenderer.send(SCREENSHOT_ANNOTATE_SAVE_CHANNEL, pngDataUrl),
        onScreenshotAttach: (callback: (pngDataUrl: string) => void) => {
            const listener = (_event: unknown, pngDataUrl: string) => callback(pngDataUrl);
            ipcRenderer.on(SCREENSHOT_ATTACH_CHANNEL, listener);
            return () => ipcRenderer.removeListener(SCREENSHOT_ATTACH_CHANNEL, listener);
        },
    },
    /**
     * Pop-out address-bar bridge (see popout-chrome.ts / popout-window-host.ts),
     * used from two renderers inside the same pop-out window: the chrome strip
     * drives `nav` / `navigate` / `openExternal` / `copyUrl` / `onState`, while
     * the popped-out page only sends `nav` for its injected Alt+←/→, Ctrl+R and
     * Ctrl+L shortcuts. The main process routes each request by sender.
     */
    /**
     * Native Edit ▸ Copy bridge (see `terminal-copy.ts`). The main process pushes
     * `onCopy` when the menu item fires; a focused xterm terminal that owns a
     * selection copies it and calls `copyHandled()` so the main process skips its
     * `webContents.copy()` fallback. Silence means "not a terminal" and the
     * fallback copies the DOM selection as usual.
     */
    menu: {
        onCopy: (callback: () => void) => {
            const listener = () => callback();
            ipcRenderer.on(MENU_COPY_CHANNEL, listener);
            return () => ipcRenderer.removeListener(MENU_COPY_CHANNEL, listener);
        },
        copyHandled: () => ipcRenderer.send(MENU_COPY_HANDLED_CHANNEL),
    },
    popout: {
        nav: (action: string) => ipcRenderer.send(POPOUT_NAV_CHANNEL, action),
        navigate: (url: string) => ipcRenderer.send(POPOUT_NAVIGATE_CHANNEL, url),
        openExternal: () => ipcRenderer.send(POPOUT_OPEN_EXTERNAL_CHANNEL),
        copyUrl: () => ipcRenderer.send(POPOUT_COPY_URL_CHANNEL),
        onState: (callback: (state: PopOutState) => void) => {
            const listener = (_event: unknown, state: PopOutState) => callback(state);
            ipcRenderer.on(POPOUT_STATE_CHANNEL, listener);
            return () => ipcRenderer.removeListener(POPOUT_STATE_CHANNEL, listener);
        },
    },
    /**
     * HTML page tab bridge — compatibility wrapper for SPAs that predate `file`
     * sources on {@link browser}. Each `pageId` maps to the browser view
     * `html-page:<pageId>`; `open` opens it as a `file` source and narrows the
     * reply to open metadata or `{ ok: false, reason }` (a refusal lets the SPA
     * fall back to the source viewer), and `onState` reports loading / loaded /
     * failed for those views only. All view logic lives behind `browser`.
     */
    htmlPage: {
        open: async (pageId: string, filePath: string): Promise<HtmlPageOpenResult> =>
            toHtmlPageOpenResult(await browser.open(HTML_PAGE_VIEW_PREFIX + pageId, { kind: 'file', path: filePath }, HTML_PAGE_SESSION_KEY)),
        setBounds: (pageId: string, rect: HtmlPageRect | null) => browser.setBounds(HTML_PAGE_VIEW_PREFIX + pageId, rect),
        hide: (pageId: string) => browser.hide(HTML_PAGE_VIEW_PREFIX + pageId),
        close: (pageId: string) => browser.close(HTML_PAGE_VIEW_PREFIX + pageId),
        reload: (pageId: string) => browser.nav(HTML_PAGE_VIEW_PREFIX + pageId, 'reload'),
        openExternal: (pageId: string) => browser.openViewExternal(HTML_PAGE_VIEW_PREFIX + pageId),
        onState: (callback: (state: HtmlPageLoadState) => void) => browser.onState(state => {
            if (state.viewId.startsWith(HTML_PAGE_VIEW_PREFIX)) { callback(toHtmlPageLoadState(state.viewId.slice(HTML_PAGE_VIEW_PREFIX.length), state)); }
        }),
    },
    extensionCanvas: {
        open: (viewId: string, workspaceId: string, canvasId: string, reload?: boolean): Promise<
            { ok: true; embed: 'webview'; src: string; partition: string; title?: string } | { ok: false; message: string }
        > => ipcRenderer.invoke(EXTENSION_CANVAS_OPEN_CHANNEL, viewId, workspaceId, canvasId, reload),
        adopt: (viewId: string, guestId: number): Promise<void> =>
            ipcRenderer.invoke(EXTENSION_CANVAS_ADOPT_CHANNEL, viewId, guestId),
        close: (viewId: string) => ipcRenderer.send(EXTENSION_CANVAS_CLOSE_CHANNEL, viewId),
        onState: (callback: (state: ExtensionCanvasGuestState & { viewId: string }) => void) => {
            const listener = (_event: unknown, state: ExtensionCanvasGuestState & { viewId: string }) => callback(state);
            ipcRenderer.on(EXTENSION_CANVAS_STATE_CHANNEL, listener);
            return () => ipcRenderer.removeListener(EXTENSION_CANVAS_STATE_CHANNEL, listener);
        },
    },
    browser,
} as const;

contextBridge.exposeInMainWorld('cocDesktop', api);

export type CocDesktopApi = typeof api;
