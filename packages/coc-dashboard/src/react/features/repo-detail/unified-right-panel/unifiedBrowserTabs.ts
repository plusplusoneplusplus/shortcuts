/**
 * unifiedBrowserTabs — pure rules for the panel's general-purpose `browser` tab.
 *
 * A browser tab is workspace-owned and a web page is session-only: it never
 * reaches storage, so restarting CoC starts with none. Each Browser open is a new tab (no dedupe
 * by URL), and the tab carries the concrete owner the dock targeted when it was
 * opened. That identity governs routing; each engine's persistent sign-ins are
 * shared installation-wide. Changing the dock target never retargets a tab.
 *
 * With `features.chatScopedBrowserTabs` on, a tab opened while a conversation
 * is selected belongs to that conversation (`browserChatId`) and shows only in
 * its view; a tab opened with no conversation stays workspace-global. Copies
 * of a tab (duplicate, popup, reopen) keep the source's owner exactly.
 *
 * A tab may also show a `coc://` page (Terminal, Settings, To-do, Canvas, Artifact, Notes, Git, Ralph).
 * Such a tab is persisted, and opening a page focuses a visible tab already
 * showing it for the same owner (`openCocPageTab`). Canvas and Artifact pages
 * match by record id and Ralph pages by session id, so each keeps its own tab.
 *
 * URL handling is deliberately narrow: only http(s) is accepted, a bare domain
 * gets `https://` (loopback hosts get `http://`), and arbitrary text is rejected.
 * Only text the user types in the address bar may become a web search
 * (`resolveTypedBrowserAddress`, `features.browserSearchEngine`); stored tabs,
 * chat links and popups always go through the strict `normalizeBrowserUrl`.
 */

import { isChatScopedBrowserTabsEnabled, type BrowserSearchEngine } from '../../../utils/config';
import { activateTab, openTab, visibleTabs, type OpenUnifiedTabInput, type UnifiedPanelState, type UnifiedPanelTab } from './unifiedPanelTabsModel';
import { isArtifactCanvasType } from '../../../shared/canvasLink';
import { artifactIdOfAddress, artifactPageResourceId, canvasIdOfAddress, canvasPageResourceId, cocAddressLabel, cocPageKindOf, formatCocAddress, isCocAddressText, parseCocAddress, ralphSessionIdOfAddress } from './unifiedPanelAddresses';
import type { PersistedGitView } from '../../git/repoGitTab/types';

export type BrowserUrlResult =
    | { ok: true; url: string }
    | { ok: false; reason: string };

/** The label a tab shows before its page reports a title. */
export const BLANK_BROWSER_LABEL = 'New Tab';

const NOT_A_URL = 'Not a URL. Enter a web address such as example.com.';
const MAX_BROWSER_URL_LENGTH = 8192;

function loadableUrl(url: URL): BrowserUrlResult {
    return url.href.length > MAX_BROWSER_URL_LENGTH
        ? { ok: false, reason: 'That URL is too long (maximum 8192 characters).' }
        : { ok: true, url: url.href };
}

const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const HOST_PORT = /^[^/?#:@\s]+:\d+(?:[/?#]|$)/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;

function isLoopbackHost(hostname: string): boolean {
    return hostname === 'localhost'
        || hostname.endsWith('.localhost')
        || hostname === '[::1]'
        || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

/** An address that means "this machine", so which machine opens it matters. */
export function isLoopbackUrl(url: string | undefined): boolean {
    return url !== undefined && URL.canParse(url) && /^https?:$/.test(new URL(url).protocol) && isLoopbackHost(new URL(url).hostname);
}

/** A host a bare entry may name: localhost, an IP literal, or a dotted domain with a letter TLD. */
function isPlausibleHost(hostname: string): boolean {
    if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
    if (hostname.startsWith('[') && hostname.endsWith(']')) return true;
    if (IPV4.test(hostname)) return hostname.split('.').every(part => Number(part) <= 255);
    const labels = hostname.split('.');
    if (labels.length < 2) return false;
    if (!labels.every(label => LABEL.test(label) || /^xn--/i.test(label))) return false;
    return /^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/i.test(labels[labels.length - 1]);
}

/**
 * Normalize what the user typed or pasted into a loadable http(s) URL.
 *
 * - `http://…` / `https://…` are parsed as-is.
 * - Any other scheme (`file:`, `javascript:`, `ftp://`, …) is unsupported.
 * - A bare `host[:port][/path]` gets `https://`, or `http://` for loopback.
 * - Text with spaces, or a bare word with no domain shape, is not a URL.
 */
export function normalizeBrowserUrl(input: string): BrowserUrlResult {
    const text = input.trim();
    if (text === '') return { ok: false, reason: 'Enter a URL.' };
    if (text.length > MAX_BROWSER_URL_LENGTH) return { ok: false, reason: 'That URL is too long (maximum 8192 characters).' };
    const scheme = SCHEME.exec(text);
    const hasScheme = scheme !== null && !HOST_PORT.test(text);
    if (hasScheme) {
        const protocol = scheme[1].toLowerCase();
        if (protocol !== 'http' && protocol !== 'https') {
            return { ok: false, reason: `${protocol}: URLs are not supported. Use http or https.` };
        }
        let url: URL;
        try {
            url = new URL(text);
        } catch {
            return { ok: false, reason: 'That URL is malformed.' };
        }
        if (url.hostname === '') return { ok: false, reason: 'That URL has no host.' };
        return loadableUrl(url);
    }
    if (/\s/.test(text)) return { ok: false, reason: NOT_A_URL };
    if (text.startsWith('//') || text.startsWith('/')) {
        return { ok: false, reason: NOT_A_URL };
    }
    let url: URL;
    try {
        url = new URL(`https://${text}`);
    } catch {
        return { ok: false, reason: NOT_A_URL };
    }
    if (url.username !== '' || url.password !== '' || !isPlausibleHost(url.hostname)) {
        return { ok: false, reason: NOT_A_URL };
    }
    if (isLoopbackHost(url.hostname)) url.protocol = 'http:';
    return loadableUrl(url);
}

const SEARCH_URLS: Record<Exclude<BrowserSearchEngine, 'off'>, string> = {
    google: 'https://www.google.com/search?q=',
    bing: 'https://www.bing.com/search?q=',
    duckduckgo: 'https://duckduckgo.com/?q=',
};

/**
 * Resolve text typed in the address bar. A web address loads as with
 * `normalizeBrowserUrl`; other text becomes a search with `engine`, unless the
 * engine is off or the text names a scheme (`javascript:`, `file://`, …),
 * which keeps its error.
 */
export function resolveTypedBrowserAddress(input: string, engine: BrowserSearchEngine): BrowserUrlResult {
    const direct = normalizeBrowserUrl(input);
    const text = input.trim();
    if (direct.ok || engine === 'off' || text === '' || hasExplicitUrlScheme(text)) return direct;
    return normalizeBrowserUrl(SEARCH_URLS[engine] + encodeURIComponent(text));
}

const URL_LIKE_SCHEME = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:javascript|data|file|mailto|about|blob|view-source|chrome):)/i;

/**
 * Whether text was clearly written as a URL with a scheme (`x://…`, or a
 * well-known non-web scheme such as `javascript:`), as opposed to a bare
 * `host:port` or a file-search query like `todo: fix`.
 */
export function hasExplicitUrlScheme(input: string): boolean {
    return URL_LIKE_SCHEME.test(input.trim());
}

/** The label a tab shows for a URL before its page reports a title. */
export function browserLabelForUrl(url: string | undefined): string {
    if (!url) return BLANK_BROWSER_LABEL;
    if (isCocAddressText(url)) {
        const address = parseCocAddress(url);
        return 'error' in address ? BLANK_BROWSER_LABEL : cocAddressLabel(address);
    }
    try {
        return new URL(url).host || BLANK_BROWSER_LABEL;
    } catch {
        return BLANK_BROWSER_LABEL;
    }
}

let browserSequence = 0;

/** A fresh, page-unique browser tab resource id; also the desktop view id. */
export function newBrowserResourceId(): string {
    browserSequence += 1;
    return `browser-${Date.now().toString(36)}-${browserSequence}`;
}

export interface BrowserOpenContext {
    /** The concrete workspace the dock targeted — the tab's owner and session identity. */
    ownerWorkspaceId: string;
    ownerRoutingRef?: string | null;
    chatId: string | null;
    repoLabel?: string;
    /**
     * The owning conversation, copied from a source tab; `null` keeps the copy
     * workspace-global. Omitted, the selected `chatId` owns the tab when
     * `features.chatScopedBrowserTabs` is on.
     */
    browserChatId?: string | null;
}

/** A new browser tab, blank or pointed at an already-normalized URL. */
export function browserOpenInput(context: BrowserOpenContext, url?: string): OpenUnifiedTabInput {
    const owner = context.browserChatId !== undefined
        ? context.browserChatId
        : isChatScopedBrowserTabsEnabled() ? context.chatId : null;
    return {
        kind: 'browser',
        ownerWorkspaceId: context.ownerWorkspaceId,
        ...(context.ownerRoutingRef === undefined ? {} : { ownerRoutingRef: context.ownerRoutingRef }),
        chatId: context.chatId,
        resourceId: newBrowserResourceId(),
        label: browserLabelForUrl(url),
        ...(context.repoLabel ? { repoLabel: context.repoLabel } : {}),
        ...(url ? { browserUrl: url } : {}),
        ...(owner ? { browserChatId: owner } : {}),
    };
}

/**
 * The temporary site-session identity of a tab: its concrete owner. Tabs of
 * one concrete workspace share sign-ins; another workspace or clone host does
 * not.
 */
export function browserSessionKey(tab: { ownerWorkspaceId: string; ownerRoutingRef?: string | null }): string {
    return tab.ownerRoutingRef || tab.ownerWorkspaceId;
}

/** Whether a tab is a web tab whose current page (or blank page) can open again. */
export function canDuplicateBrowserTab(tab: UnifiedPanelTab): boolean {
    return tab.kind === 'browser' && (!tab.browserUrl || normalizeBrowserUrl(tab.browserUrl).ok);
}

/**
 * A fresh, independent copy of a browser tab: same owner scope, engine pin and
 * committed http(s) URL, with a new view id so no live guest, control session
 * or page history carries over. `chatId` is the viewing chat, which selects the
 * copy there, as a page-requested tab does; the copy keeps the source's owning
 * conversation. Null when `canDuplicateBrowserTab` is false.
 */
export function duplicateBrowserTabInput(tab: UnifiedPanelTab, chatId: string | null): OpenUnifiedTabInput | null {
    const normalized = tab.browserUrl ? normalizeBrowserUrl(tab.browserUrl) : null;
    if (tab.kind !== 'browser' || normalized?.ok === false) return null;
    const url = normalized?.ok ? normalized.url : undefined;
    return {
        ...browserOpenInput({
            ownerWorkspaceId: tab.ownerWorkspaceId,
            ...(tab.ownerRoutingRef === undefined ? {} : { ownerRoutingRef: tab.ownerRoutingRef }),
            chatId,
            ...(tab.repoLabel ? { repoLabel: tab.repoLabel } : {}),
            browserChatId: tab.browserChatId ?? null,
        }, url),
        label: tab.label,
        ...(tab.browserEngine ? { browserEngine: tab.browserEngine } : {}),
    };
}

/** A record to open on a Canvas or Artifact page. */
export interface CanvasPageRecord {
    id: string;
    title?: string;
    /** The record type, when known; static types open as an Artifact. */
    type?: string;
    /** Open as an Artifact even without a type (an `artifact://` link). */
    artifact?: boolean;
}

/**
 * The web tab a record opens in, kept with the chat that linked it: static
 * output (Markdown, code, SVG, Excalidraw) at `coc://artifact/<id>`, anything
 * else at `coc://canvas/<id>`. The resource id is stable, so opening that
 * record again focuses this tab instead of stacking another.
 */
export function canvasPageInput(
    canvas: CanvasPageRecord,
    context: BrowserOpenContext & { repoLabel?: string },
): OpenUnifiedTabInput {
    const title = canvas.title?.trim() ?? '';
    const chatId = context.browserChatId !== undefined ? context.browserChatId : context.chatId;
    const artifact = canvas.artifact === true || isArtifactCanvasType(canvas.type);
    return {
        ...browserOpenInput(context, formatCocAddress(artifact
            ? { kind: 'artifact', artifactId: canvas.id }
            : { kind: 'canvas', canvasId: canvas.id })),
        resourceId: artifact ? artifactPageResourceId(chatId, canvas.id) : canvasPageResourceId(chatId, canvas.id),
        label: title !== '' ? title : artifact ? 'Untitled artifact' : 'Untitled canvas',
    };
}

/**
 * The panel workspace's Notes page. `coc://notes` opens the collection;
 * `coc://notes/<path>` selects that note. One page per workspace, so a later
 * open focuses it and the address follows the path.
 */
export function notesPageInput(context: BrowserOpenContext, notePath?: string): OpenUnifiedTabInput {
    const path = notePath?.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    return {
        ...browserOpenInput({ ...context, browserChatId: null }, formatCocAddress(path ? { kind: 'notes', notePath: path } : { kind: 'notes' })),
        resourceId: 'coc-notes',
        label: 'Notes',
    };
}

/**
 * The panel workspace's Git page. `coc://git` opens plain history;
 * `coc://git/member/<id>` and a commit/branch/working-tree view deep-link into it.
 * One page per workspace, so a later open focuses it and the address follows the view.
 */
export function gitPageInput(context: BrowserOpenContext, address?: { gitMemberId?: string; view?: PersistedGitView }): OpenUnifiedTabInput {
    return {
        ...browserOpenInput({ ...context, browserChatId: null }, formatCocAddress({ kind: 'git', ...address })),
        resourceId: 'coc-git',
        label: 'Git',
    };
}

/**
 * The status page of one Ralph session: `coc://ralph/<sessionId>`, owned by the
 * workspace whose server runs the session. Workspace-global (no owning chat),
 * so it stays while the main pane moves between the session's iteration chats.
 * The resource id is stable, so the tab id is keyed by owner plus session.
 */
export function ralphPageInput(context: Omit<BrowserOpenContext, 'browserChatId'>, sessionId: string): OpenUnifiedTabInput {
    return {
        ...browserOpenInput({ ...context, browserChatId: null }, formatCocAddress({ kind: 'ralph', sessionId })),
        resourceId: `coc-ralph:${sessionId}`,
        label: 'Ralph',
    };
}

/** Whether `tab` is a web tab showing `input`'s `coc://` page for the same owner. */
export function isSameCocPageTab(tab: UnifiedPanelTab, input: OpenUnifiedTabInput): boolean {
    const kind = cocPageKindOf(input.browserUrl);
    if (kind === null || tab.kind !== 'browser' || cocPageKindOf(tab.browserUrl) !== kind) return false;
    if (tab.ownerWorkspaceId !== input.ownerWorkspaceId) return false;
    if ((tab.ownerRoutingRef ?? null) !== (input.ownerRoutingRef ?? null)) return false;
    if (kind === 'canvas') return canvasIdOfAddress(tab.browserUrl) === canvasIdOfAddress(input.browserUrl);
    if (kind === 'artifact') return artifactIdOfAddress(tab.browserUrl) === artifactIdOfAddress(input.browserUrl);
    if (kind === 'ralph') return ralphSessionIdOfAddress(tab.browserUrl) === ralphSessionIdOfAddress(input.browserUrl);
    return true;
}

/**
 * Open a `coc://` page tab, or focus the visible tab already showing that page
 * for the same owner. `input` is a `browserOpenInput` at the page's address.
 */
export function openCocPageTab(state: UnifiedPanelState, input: OpenUnifiedTabInput): UnifiedPanelState {
    const existing = visibleTabs(state, input.chatId, false).find(tab => isSameCocPageTab(tab, input));
    return existing ? activateTab(state, input.chatId, existing.id) : openTab(state, input);
}
