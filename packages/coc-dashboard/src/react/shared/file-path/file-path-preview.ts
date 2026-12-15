/**
 * File path hover preview for markdown-rendered `.file-path-link` spans.
 *
 * React migration kept file-path markup but dropped the legacy delegated
 * hover handlers. This module restores tooltip previews via global delegation.
 */

import { toForwardSlashes } from '@plusplusoneplusplus/coc-core/platform/path-utils';
import { escapeHtmlAttribute as escapeHtml } from '@plusplusoneplusplus/tiptap-kit/html';
import { getLinkHandlersConfig } from '../../hooks/useLinkHandlers';
import { openLink } from '../../utils/link-handler';
import { getSpaCocClient, getSpaCocClientErrorMessage } from '../../api/cocClient';
import { getCocClientForWorkspace } from '../../repos/cloneRegistry';
import { isRemoteWorkspace } from '../../repos/remoteWorkspaceAggregation';
import { withRemoteWorkspaces } from '../../repos/workspacesWithRemote';
import {
    isSourceCanvasResolveError,
    resolveSourceCanvasTarget,
} from '../../features/chat/source-canvas/resolve';
import { SHOW_SOURCE_CANVAS_FOR_CHAT_LINKS } from '../../featureFlags';
import { getLocalFileLinkKind } from '../../../shared/markdown/markdownCore';
import { OPEN_CANVAS_REFERENCE_EVENT, parseCanvasLink } from '../canvasLink';
import { isAbsolutePath } from '../../utils/path-resolution';
import { isHtmlPageTabEnabled } from '../../utils/config';
import { routeProjectFileLinkNow } from '../project-files/projectFileLinks';
import { workspacePreviewClient } from '../file-viewer/workspacePreview';
import { panelBrowserLinkFromClick, requestPanelBrowserTab } from './browser-bridge';
import { desktopHtmlPageBridge, type DesktopHtmlPageBridge, type OpenHtmlPageDetail } from './html-page-bridge';
import { workspacesApi } from '../../api/workspaces';
import {
    isExternalFileReferenceHref,
    isSourceCanvasDirectoryPath,
    isSourceCanvasNotePath,
    parseFilePathRef,
    recoverDashboardFileHref,
} from '../file-path-utils';
import { filePreviews } from '../../api/filePreviews';

interface WorkspaceInfo {
    id: string;
    rootPath?: string;
    remote?: unknown;
    baseUrl?: string;
}

interface FilePreviewResponse {
    type?: 'file';
    path: string;
    fileName: string;
    lines: string[];
    totalLines: number;
    truncated: boolean;
}

interface DirectoryPreviewResponse {
    type: 'directory';
    path: string;
    dirName: string;
    entries: { name: string; isDirectory: boolean }[];
    totalEntries: number;
    truncated: boolean;
}

interface ImagePreviewResponse {
    type: 'image';
    path: string;
    fileName: string;
    mimeType: string;
    content: string;
    size: number;
}

interface ImageTooLargeResponse {
    type: 'image-too-large';
    fileName: string;
    size: number;
}

type PreviewResponse = (
    FilePreviewResponse | DirectoryPreviewResponse | ImagePreviewResponse | ImageTooLargeResponse
) & { resolvedWorkspaceId?: string };

interface CacheEntry {
    data: PreviewResponse | null;
    error: string | null;
    timestamp: number;
}

export interface FileReference {
    /** Bare path used by the source canvas; excludes any trailing line suffix. */
    filePath: string;
    /** Original path-like reference used by the legacy review dialog fallback. */
    reviewFilePath?: string;
    wsId?: string;
    line?: number;
    endLine?: number;
    sourceFilePath?: string;
    chatId?: string;
    /** Durable identity of the server the link's content came from (thread results). */
    serverIdentity?: string;
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const WORKSPACE_CACHE_TTL_MS = 30 * 1000;
const MAX_CACHE_ENTRIES = 50;
const HOVER_DELAY_MS = 250;
const TOOLTIP_GAP_PX = 6;
const TOOLTIP_VIEWPORT_PADDING_PX = 16;
const TOOLTIP_EDGE_MARGIN_PX = 8;
const TOOLTIP_DEFAULT_MAX_WIDTH_PX = 960;
const TOOLTIP_DEFAULT_MAX_HEIGHT_PX = 560;
const TOOLTIP_MIN_USEFUL_HEIGHT_PX = 80;

const previewCache = new Map<string, CacheEntry>();

let tooltipEl: HTMLDivElement | null = null;
let hoverTimer: ReturnType<typeof setTimeout> | null = null;
let hideTimer: ReturnType<typeof setTimeout> | null = null;
let activeTarget: HTMLElement | null = null;
let activeRequestId = 0;
let isScrollingTooltip = false;
let scrollEndTimer: ReturnType<typeof setTimeout> | null = null;

let workspacesCache: WorkspaceInfo[] | null = null;
let workspacesFetchedAt = 0;
let workspacesLoading: Promise<WorkspaceInfo[]> | null = null;
let lastResolvedRootPath = '';
const htmlPageIds = new Map<string, string>();

function createTooltip(): HTMLDivElement {
    if (tooltipEl) return tooltipEl;
    const el = document.createElement('div');
    el.className = 'file-preview-tooltip';
    el.style.display = 'none';
    document.body.appendChild(el);

    el.addEventListener('mouseenter', () => {
        if (hideTimer) {
            clearTimeout(hideTimer);
            hideTimer = null;
        }
    });
    el.addEventListener('mouseleave', (event: MouseEvent) => {
        if (!isScrollingTooltip && event.buttons === 0) scheduleHide();
    });

    // Set flag immediately on mousedown so mouseleave fired before scroll
    // (e.g. when clicking a scrollbar) cannot dismiss the tooltip.
    el.addEventListener('mousedown', () => {
        isScrollingTooltip = true;
        if (scrollEndTimer) clearTimeout(scrollEndTimer);
    });

    // Prevent wheel events from scrolling the underlying page
    el.addEventListener('wheel', (event) => {
        event.stopPropagation();
    }, { passive: true });

    // Track scroll activity so mouseleave during scroll doesn't dismiss
    el.addEventListener('scroll', scheduleScrollEnd, true);

    tooltipEl = el;
    return el;
}

// The workspace id is part of the key: two clones of the same repo share file
// paths, so a path-only key would serve one clone's preview for the other's link.
function getCacheKey(path: string, wsId?: string): string {
    return `${wsId ?? ''}::${path}::20`;
}

function getFromCache(path: string, wsId?: string): CacheEntry | null {
    const entry = previewCache.get(getCacheKey(path, wsId));
    if (!entry) return null;
    if (Date.now() - entry.timestamp > CACHE_TTL_MS) {
        previewCache.delete(getCacheKey(path, wsId));
        return null;
    }
    return entry;
}

function setCache(path: string, data: PreviewResponse | null, error: string | null, wsId?: string): void {
    if (previewCache.size >= MAX_CACHE_ENTRIES) {
        const oldest = previewCache.keys().next().value;
        if (oldest) previewCache.delete(oldest);
    }
    previewCache.set(getCacheKey(path, wsId), { data, error, timestamp: Date.now() });
}

async function fetchWorkspaces(): Promise<WorkspaceInfo[]> {
    if (workspacesCache && Date.now() - workspacesFetchedAt < WORKSPACE_CACHE_TTL_MS) {
        return workspacesCache;
    }
    if (workspacesLoading) return workspacesLoading;

    workspacesLoading = workspacesApi(getSpaCocClient()).list()
        .then((body) => Array.isArray(body?.workspaces) ? body.workspaces as WorkspaceInfo[] : [])
        .catch(() => [])
        .finally(() => {
            workspacesLoading = null;
        });

    const workspaces = withRemoteWorkspaces(await workspacesLoading);
    workspacesCache = workspaces;
    workspacesFetchedAt = Date.now();
    return workspaces;
}

function normalizePath(p: string): string {
    return toForwardSlashes(p).toLowerCase();
}

/**
 * Resolve through the same target helper as the docked canvas. A group hint
 * loses to the member that owns an absolute path, while a relative group ref
 * stays relative so the server can probe live members in stored order.
 */
async function fetchPreview(path: string, knownWsId?: string, serverIdentity?: string): Promise<PreviewResponse> {
    const workspaces = await fetchWorkspaces();
    const projectFile = routeProjectFileLinkNow(parseFilePathRef(path).path, workspaces, { serverIdentity });
    if (projectFile?.kind === 'error') throw new Error(projectFile.message);
    if (projectFile) {
        try {
            return await filePreviews(workspacePreviewClient(projectFile.group.id, projectFile.group.remote ? projectFile.group.selectionId : null))
                .previewWorkspaceFile(projectFile.group.id, projectFile.absolutePath) as PreviewResponse;
        } catch (err) {
            throw new Error(getSpaCocClientErrorMessage(err, 'Failed to load preview'));
        }
    }
    const target = resolveSourceCanvasTarget(
        { fullPath: path, wsId: knownWsId },
        workspaces,
    );
    if (isSourceCanvasResolveError(target)) {
        throw new Error(target.error);
    }

    try {
        const preview = await filePreviews(getCocClientForWorkspace(target.wsId))
            .previewWorkspaceFile(target.wsId, target.path) as PreviewResponse;
        const ownerId = preview.resolvedWorkspaceId || target.wsId;
        const owner = workspaces.find((ws) => ws.id === ownerId);
        lastResolvedRootPath = owner?.rootPath ? normalizePath(owner.rootPath) : '';
        return preview;
    } catch (err) {
        throw new Error(getSpaCocClientErrorMessage(err, 'Failed to load preview'));
    }
}

/** Parse a non-negative integer data attribute, returning undefined when absent/NaN. */
function readLineAttr(el: HTMLElement, name: string): number | undefined {
    const raw = el.getAttribute(name);
    if (!raw) return undefined;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) ? n : undefined;
}

function readWorkspaceId(el: HTMLElement): string | undefined {
    return el.closest('[data-ws-id]')?.getAttribute('data-ws-id') || undefined;
}

function readFileServer(el: HTMLElement): string | undefined {
    return el.closest('[data-file-link-server]')?.getAttribute('data-file-link-server') || undefined;
}

function readSourceFilePath(el: HTMLElement): string | undefined {
    return el.closest('[data-source-file]')?.getAttribute('data-source-file') || undefined;
}

/**
 * Open the docked source canvas. `kind` discriminates the body mode the host
 * renders: `'note'` → the editable markdown NoteEditor, `'dir'` → the read-only
 * folder explorer, otherwise → the read-only syntax-highlighted source viewer.
 */
function dispatchOpenSourceCanvas(ref: FileReference, kind?: 'note' | 'dir'): void {
    window.dispatchEvent(new CustomEvent('coc-open-source-canvas', {
        detail: {
            filePath: ref.filePath,
            wsId: ref.wsId,
            line: ref.line,
            endLine: ref.endLine,
            sourceFilePath: ref.sourceFilePath,
            chatId: ref.chatId,
            ...(ref.serverIdentity ? { serverIdentity: ref.serverIdentity } : {}),
            ...(kind ? { kind } : {}),
        },
    }));
}

async function openHtmlPageOrSource(ref: FileReference, bridge: DesktopHtmlPageBridge): Promise<void> {
    try {
        const workspaces = await fetchWorkspaces();
        const target = resolveSourceCanvasTarget({
            fullPath: ref.filePath,
            wsId: ref.wsId,
            sourceFilePath: ref.sourceFilePath,
        }, workspaces);
        if (isSourceCanvasResolveError(target)) {
            dispatchOpenSourceCanvas(ref);
            return;
        }

        let filePath = target.path;
        let ownerId = target.wsId;
        if (!isAbsolutePath(filePath)) {
            // A repo-group relative ref needs the server's ordered member probe.
            const preview = await filePreviews(getCocClientForWorkspace(ownerId))
                .previewWorkspaceFile(ownerId, filePath) as PreviewResponse;
            if (!('path' in preview)) {
                dispatchOpenSourceCanvas(ref);
                return;
            }
            filePath = preview.path;
            ownerId = preview.resolvedWorkspaceId ?? ownerId;
        }
        const owner = workspaces.find(ws => ws.id === ownerId && !isRemoteWorkspace(ws));
        const remoteOwner = workspaces.some(ws => ws.id === ownerId && isRemoteWorkspace(ws));
        if (!owner || remoteOwner || !isAbsolutePath(filePath)) {
            dispatchOpenSourceCanvas(ref);
            return;
        }

        const resolved = await filePreviews(getCocClientForWorkspace(owner.id))
            .resolveWorkspaceHtml(owner.id, filePath);
        filePath = resolved.path;

        const pageKey = `${ref.wsId ?? owner.id}\0${filePath}`;
        let pageId = htmlPageIds.get(pageKey);
        if (!pageId) {
            pageId = crypto.randomUUID();
            htmlPageIds.set(pageKey, pageId);
        }
        const result = await bridge.open(pageId, filePath);
        if (!result.ok) {
            htmlPageIds.delete(pageKey);
            dispatchOpenSourceCanvas(ref);
            return;
        }
        const detail: OpenHtmlPageDetail = {
            pageId, filePath, wsId: owner.id, scopeWsId: ref.wsId ?? owner.id, chatId: ref.chatId,
        };
        window.dispatchEvent(new CustomEvent('coc-open-html-page', { detail }));
        if (!detail.handled) {
            bridge.close(pageId);
            dispatchOpenSourceCanvas(ref);
        }
    } catch (error) {
        console.error('Failed to open HTML page:', error);
        dispatchOpenSourceCanvas(ref);
    }
}

function dispatchOpenMarkdownReview(ref: FileReference): void {
    const detail: { filePath: string; wsId?: string; sourceFilePath?: string } = {
        filePath: ref.reviewFilePath ?? ref.filePath,
    };
    if (ref.wsId) {
        detail.wsId = ref.wsId;
    }
    if (ref.sourceFilePath) {
        detail.sourceFilePath = ref.sourceFilePath;
    }
    window.dispatchEvent(new CustomEvent('coc-open-markdown-review', { detail }));
}

/**
 * Chat links and portaled tool previews share one file-opening event, carrying
 * the originating chat, workspace, source path, and line range. The chat host
 * chooses the unified panel or its mobile/embedded fallback. Other surfaces and
 * flag-off links retain the floating review dialog.
 */
function openFileReference(sourceEl: HTMLElement, ref: FileReference): void {
    hideTooltip();
    // A preview owns its file context even when it is outside the transcript.
    // Let that host use the same resolver before the chat/dialog fallback.
    if (!sourceEl.dispatchEvent(new CustomEvent('coc-open-file-reference', {
        bubbles: true, cancelable: true, detail: ref,
    }))) return;
    const chat = sourceEl.closest('.chat-message,[data-chat-id]');

    if (SHOW_SOURCE_CANVAS_FOR_CHAT_LINKS) {
        if (isSourceCanvasDirectoryPath(ref.filePath) && chat) {
            dispatchOpenSourceCanvas(ref, 'dir');
            return;
        }
        if (
            isSourceCanvasNotePath(ref.filePath)
            && ref.wsId?.startsWith('group-')
            && chat
        ) {
            // Repo-group access widens only the read-only preview route. Keep a
            // group-scoped Markdown ref in the source viewer so the server can
            // probe members without granting group-scoped write access.
            dispatchOpenSourceCanvas(ref);
            return;
        }
        if (isSourceCanvasNotePath(ref.filePath) && chat) {
            dispatchOpenSourceCanvas(ref, 'note');
            return;
        }
        if (!isSourceCanvasNotePath(ref.filePath) && chat) {
            const bridge = desktopHtmlPageBridge();
            if (bridge && isHtmlPageTabEnabled() && /\.html?$/i.test(ref.filePath)) {
                void openHtmlPageOrSource(ref, bridge);
                return;
            }
            dispatchOpenSourceCanvas(ref);
            return;
        }
    }

    dispatchOpenMarkdownReview(ref);
}

/** Open a clicked `.file-path-link` span. */
function openFilePathLink(link: HTMLElement): void {
    const fullPath = link.getAttribute('data-full-path');
    if (!fullPath) return;

    const parsed = parseFilePathRef(fullPath);
    openFileReference(link, {
        filePath: parsed.path,
        reviewFilePath: fullPath,
        wsId: readWorkspaceId(link),
        line: readLineAttr(link, 'data-line') ?? parsed.line,
        endLine: readLineAttr(link, 'data-end-line') ?? parsed.endLine,
        sourceFilePath: readSourceFilePath(link),
        chatId: link.closest('[data-chat-id]')?.getAttribute('data-chat-id') || undefined,
        serverIdentity: readFileServer(link),
    });
}

function findPathLink(target: EventTarget | null): HTMLElement | null {
    if (!(target instanceof HTMLElement)) return null;
    if (target.classList.contains('file-path-link')) return target;
    return target.closest('.file-path-link');
}

function findMdLink(target: EventTarget | null): HTMLElement | null {
    if (!(target instanceof HTMLElement)) return null;
    const link = target.classList.contains('md-link')
        ? target
        : target.closest<HTMLElement>('.md-link');
    if (!link) return null;
    // Skip anchor links (handled separately for ToC navigation)
    if (link.classList.contains('md-anchor-link') || link.hasAttribute('download')) return null;
    return link;
}

function findLocalMarkdownAnchor(target: EventTarget | null): HTMLAnchorElement | null {
    if (!(target instanceof HTMLElement)) return null;
    const link = target.closest<HTMLAnchorElement>('a[href]');
    if (!link) return null;
    if (link.hasAttribute('download')) return null;
    const markdown = link.closest('.chat-message,[data-chat-id],.markdown-body,[data-markdown-file-links]');
    if (!markdown) return null;
    const href = link.getAttribute('href') || '';
    if (!getLocalFileLinkKind(href)) return null;
    return link;
}

function findMarkdownReferenceLink(target: EventTarget | null): HTMLElement | null {
    return findMdLink(target) ?? findLocalMarkdownAnchor(target);
}

/**
 * Match any `<a href>` markdown link inside a conversation bubble
 * (`.chat-message`) for the lightweight hover *source hint* — a small tooltip
 * that reveals the link's raw target. Applies to BOTH internal note/file
 * anchors and external URLs; unlike {@link findLocalMarkdownAnchor} it does not
 * filter by kind because the hint shows the bare href for everything.
 *
 * `.file-path-link` spans keep their own rich content preview and are skipped
 * here; bare in-page `#`/process-deeplink anchors have no useful target and are
 * skipped too.
 */
function findChatAnchorForHint(target: EventTarget | null): HTMLAnchorElement | null {
    if (!(target instanceof HTMLElement)) return null;
    const link = target.closest<HTMLAnchorElement>('a[href]');
    if (!link) return null;
    if (!link.closest('.chat-message')) return null;
    // File-path spans keep their existing rich preview tooltip.
    if (link.classList.contains('file-path-link') || link.hasAttribute('data-full-path')) return null;
    // Links with their own hover card (PR chips) already show where they go.
    if (link.hasAttribute('data-hover-card')) return null;
    const href = link.getAttribute('href') || '';
    if (!href || href.startsWith('#')) return null;
    return link;
}

/**
 * An http(s) `<a href>` inside a chat bubble that the right panel's browser
 * tab may open. Links a configured link handler owns (Teams, OneNote, …)
 * stay with that handler.
 */
function readMarkdownHref(link: HTMLElement): string {
    return link.getAttribute('data-href') || link.getAttribute('href') || '';
}

function decodeMarkdownPath(path: string): string {
    try { return decodeURIComponent(path); } catch { return path; }
}

function fileReferenceFromMarkdownHref(link: HTMLElement, href: string): FileReference {
    const { path, line, endLine } = parseFilePathRef(toForwardSlashes(href));
    return {
        filePath: /^file:/i.test(href) ? path : decodeMarkdownPath(path),
        reviewFilePath: href,
        wsId: readWorkspaceId(link),
        line,
        endLine,
        sourceFilePath: readSourceFilePath(link),
        chatId: link.closest('[data-chat-id]')?.getAttribute('data-chat-id') || undefined,
        serverIdentity: readFileServer(link),
    };
}

function positionTooltip(target: HTMLElement): void {
    const tip = createTooltip();
    const rect = target.getBoundingClientRect();
    const measured = tip.getBoundingClientRect();
    const tipWidth = measured.width > 0
        ? measured.width
        : Math.min(window.innerWidth * 0.8, TOOLTIP_DEFAULT_MAX_WIDTH_PX);
    const tipHeight = measured.height > 0
        ? measured.height
        : Math.min(window.innerHeight * 0.75, TOOLTIP_DEFAULT_MAX_HEIGHT_PX);

    let left = rect.left;
    let top = rect.bottom + TOOLTIP_GAP_PX;
    let isAbove = false;

    if (left + tipWidth > window.innerWidth - TOOLTIP_VIEWPORT_PADDING_PX) {
        left = window.innerWidth - tipWidth - TOOLTIP_VIEWPORT_PADDING_PX;
    }
    if (left < TOOLTIP_EDGE_MARGIN_PX) left = TOOLTIP_EDGE_MARGIN_PX;

    if (top + tipHeight > window.innerHeight - TOOLTIP_VIEWPORT_PADDING_PX) {
        // Try placing above the link
        const aboveTop = rect.top - tipHeight - TOOLTIP_GAP_PX;
        top = Math.max(TOOLTIP_EDGE_MARGIN_PX, aboveTop);
        isAbove = true;
    }

    // Compute max-height so the tooltip never intrudes into the link's bounding rect.
    let maxHeight: number;
    if (isAbove) {
        // Bottom edge of tooltip must stay at or above rect.top - TOOLTIP_GAP_PX
        maxHeight = Math.min(rect.top - TOOLTIP_GAP_PX - top, TOOLTIP_DEFAULT_MAX_HEIGHT_PX);
        if (maxHeight < TOOLTIP_MIN_USEFUL_HEIGHT_PX) {
            // Not enough room above — fall back to below with scroll
            top = rect.bottom + TOOLTIP_GAP_PX;
            maxHeight = Math.min(
                window.innerHeight - TOOLTIP_VIEWPORT_PADDING_PX - top,
                TOOLTIP_DEFAULT_MAX_HEIGHT_PX,
            );
        }
    } else {
        maxHeight = Math.min(
            window.innerHeight - TOOLTIP_VIEWPORT_PADDING_PX - top,
            TOOLTIP_DEFAULT_MAX_HEIGHT_PX,
        );
    }

    tip.style.maxHeight = `${Math.max(maxHeight, TOOLTIP_MIN_USEFUL_HEIGHT_PX)}px`;

    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
}

function scheduleHide(): void {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
        hideTooltip();
    }, 200);
}

/** Reset the scroll-tracking flag and hide the tooltip if the pointer has left. */
function onScrollEnd(): void {
    isScrollingTooltip = false;
    if (tooltipEl && !tooltipEl.matches(':hover')) {
        scheduleHide();
    }
}

/** Mark scrolling as active and (re-)schedule the scroll-end reset timer. */
function scheduleScrollEnd(): void {
    isScrollingTooltip = true;
    if (scrollEndTimer) clearTimeout(scrollEndTimer);
    scrollEndTimer = setTimeout(onScrollEnd, 150);
}

function hideTooltip(): void {
    if (hoverTimer) {
        clearTimeout(hoverTimer);
        hoverTimer = null;
    }
    if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
    }
    if (tooltipEl) tooltipEl.style.display = 'none';
    activeTarget = null;
}

/** Attach scroll-tracking guard directly to the tooltip body element.
 *  The `scroll` event does not bubble, so a capture listener on the outer
 *  tooltip cannot reliably detect scrolling inside the body. */
function attachBodyScrollGuard(): void {
    if (!tooltipEl) return;
    const body = tooltipEl.querySelector('.file-preview-tooltip-body');
    if (!body) return;
    body.addEventListener('scroll', scheduleScrollEnd);
}

function renderLoading(path: string): void {
    const tip = createTooltip();
    // Rich preview reuses the shared tooltip; shed the compact hint variant.
    tip.classList.remove('file-preview-tooltip--hint');
    const fileName = path.split('/').pop() || path;
    tip.innerHTML =
        `<div class="file-preview-tooltip-header">${escapeHtml(fileName)}</div>` +
        '<div class="file-preview-tooltip-body file-preview-tooltip-loading">Loading…</div>';
    tip.style.display = 'block';
    attachBodyScrollGuard();
}

function renderError(message: string): void {
    const tip = createTooltip();
    tip.innerHTML =
        '<div class="file-preview-tooltip-header">Preview Error</div>' +
        `<div class="file-preview-tooltip-body file-preview-tooltip-error">${escapeHtml(message)}</div>`;
    tip.style.display = 'block';
    attachBodyScrollGuard();
}

/** Detect task files by checking for `/tasks/` relative to workspace root, or legacy `.vscode/tasks/`. */
function getTaskRelativePath(filePath: string): string | null {
    const normalized = normalizePath(filePath);
    // Legacy pattern: .vscode/tasks/
    const legacyMarker = '.vscode/tasks/';
    const legacyIdx = normalized.indexOf(legacyMarker);
    if (legacyIdx !== -1) return toForwardSlashes(filePath).slice(filePath.toLowerCase().indexOf(legacyMarker) + legacyMarker.length);
    // Modern pattern: <workspaceRoot>/tasks/
    if (lastResolvedRootPath) {
        const prefix = lastResolvedRootPath.endsWith('/') ? lastResolvedRootPath + 'tasks/' : lastResolvedRootPath + '/tasks/';
        if (normalized.startsWith(prefix)) return toForwardSlashes(filePath).slice(filePath.length - (normalized.length - prefix.length));
    }
    return null;
}

function renderPreview(data: FilePreviewResponse): void {
    const tip = createTooltip();
    const gutterWidth = String(data.lines.length).length + 1;
    const rows = data.lines.map((line, i) =>
        '<div class="file-preview-line">' +
        `<span class="file-preview-line-number" style="min-width:${gutterWidth}ch">${i + 1}</span>` +
        `<span class="file-preview-line-content">${escapeHtml(line) || '\u200B'}</span>` +
        '</div>'
    ).join('');
    const totalLabel = data.truncated ? ` (${data.totalLines} total)` : '';

    const taskRelativePath = getTaskRelativePath(data.path);
    const isTaskFile = taskRelativePath !== null;
    const gotoBtn = isTaskFile
        ? `<button class="file-preview-goto-btn" data-task-path="${escapeHtml(taskRelativePath)}" title="Reveal in Tasks Panel">\u2B08</button>`
        : '';

    tip.innerHTML =
        '<div class="file-preview-tooltip-header">' +
        `<span class="file-preview-tooltip-filename">${escapeHtml(data.fileName)}</span>` +
        `<span class="file-preview-tooltip-info">${gotoBtn}${data.lines.length} lines${escapeHtml(totalLabel)}</span>` +
        '</div>' +
        '<div class="file-preview-tooltip-body">' +
        `<div class="file-preview-lines">${rows}</div>` +
        '</div>';
    tip.style.display = 'block';
    attachBodyScrollGuard();
}

function renderDirectoryPreview(data: DirectoryPreviewResponse): void {
    const tip = createTooltip();
    const folderCount = data.entries.filter(e => e.isDirectory).length;
    const fileCount = data.entries.filter(e => !e.isDirectory).length;

    const rows = data.entries.map(e =>
        '<div class="file-preview-dir-entry">' +
        `<span class="file-preview-dir-icon">${e.isDirectory ? '\uD83D\uDCC1' : '\uD83D\uDCC4'}</span>` +
        `<span>${escapeHtml(e.name)}</span>` +
        '</div>'
    ).join('');

    const summary = `${folderCount} folder${folderCount !== 1 ? 's' : ''}, ${fileCount} file${fileCount !== 1 ? 's' : ''}`;
    const totalLabel = data.truncated ? ` (${data.totalEntries} total)` : '';

    tip.innerHTML =
        '<div class="file-preview-tooltip-header">' +
        `<span class="file-preview-tooltip-filename">${escapeHtml(data.dirName)}</span>` +
        `<span class="file-preview-tooltip-info">${escapeHtml(summary + totalLabel)}</span>` +
        '</div>' +
        '<div class="file-preview-tooltip-body">' +
        `<div class="file-preview-dir-listing">${rows}</div>` +
        '</div>';
    tip.style.display = 'block';
    attachBodyScrollGuard();
}

function formatFileSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderImagePreview(data: ImagePreviewResponse): void {
    const tip = createTooltip();
    tip.innerHTML =
        '<div class="file-preview-tooltip-body file-preview-image-container">' +
        `<img class="file-preview-image" src="data:${escapeHtml(data.mimeType)};base64,${data.content}" alt="${escapeHtml(data.fileName)}" />` +
        '</div>' +
        '<div class="file-preview-image-footer">' +
        `<span>\uD83D\uDCC4 ${escapeHtml(data.fileName)}</span>` +
        `<span class="file-preview-tooltip-info">${escapeHtml(formatFileSize(data.size))}</span>` +
        '</div>';

    const img = tip.querySelector('.file-preview-image') as HTMLImageElement;
    if (img) {
        img.addEventListener('error', () => {
            const container = tip.querySelector('.file-preview-image-container');
            if (container) {
                container.innerHTML =
                    '<div class="file-preview-image-error">' +
                    `\u26A0\uFE0F Unable to preview image` +
                    '</div>';
            }
        });
    }
    tip.style.display = 'block';
    attachBodyScrollGuard();
}

function renderImageTooLarge(data: ImageTooLargeResponse): void {
    const tip = createTooltip();
    tip.innerHTML =
        '<div class="file-preview-tooltip-body file-preview-image-container">' +
        '<div class="file-preview-image-error">' +
        `\uD83D\uDCC4 ${escapeHtml(data.fileName)}` +
        `<br><span class="file-preview-tooltip-info">Image too large to preview (${escapeHtml(formatFileSize(data.size))})</span>` +
        '</div>' +
        '</div>';
    tip.style.display = 'block';
    attachBodyScrollGuard();
}

function renderResponse(data: PreviewResponse): void {
    if (data.type === 'directory') {
        renderDirectoryPreview(data);
    } else if (data.type === 'image') {
        renderImagePreview(data as ImagePreviewResponse);
    } else if (data.type === 'image-too-large') {
        renderImageTooLarge(data as ImageTooLargeResponse);
    } else {
        renderPreview(data as FilePreviewResponse);
    }
}

async function showTooltip(target: HTMLElement): Promise<void> {
    const fullPath = target.getAttribute('data-full-path');
    if (!fullPath) return;

    const reqId = ++activeRequestId;
    activeTarget = target;
    renderLoading(fullPath);
    positionTooltip(target);

    // Brief pointer-events grace period: keep the link clickable if the tooltip
    // renders briefly over it before the cursor has moved away.
    if (tooltipEl) {
        tooltipEl.style.pointerEvents = 'none';
        setTimeout(() => {
            if (tooltipEl) tooltipEl.style.pointerEvents = '';
        }, 150);
    }

    const linkWsId = readWorkspaceId(target);
    const linkServer = readFileServer(target);
    const cacheScope = linkServer ? `${linkServer}|${linkWsId ?? ''}` : linkWsId;

    const cached = getFromCache(fullPath, cacheScope);
    if (cached) {
        if (activeTarget !== target || reqId !== activeRequestId) return;
        if (cached.error) renderError(cached.error);
        else if (cached.data) renderResponse(cached.data);
        positionTooltip(target);
        return;
    }

    try {
        const data = await fetchPreview(fullPath, linkWsId, linkServer);
        setCache(fullPath, data, null, cacheScope);
        if (activeTarget !== target || reqId !== activeRequestId) return;
        renderResponse(data);
        positionTooltip(target);
    } catch (err: any) {
        const msg = err?.message || 'Failed to load preview';
        setCache(fullPath, null, msg, cacheScope);
        if (activeTarget !== target || reqId !== activeRequestId) return;
        renderError(msg);
        positionTooltip(target);
    }
}

/**
 * Show the lightweight hover *source hint* for a conversation-bubble anchor:
 * a small floating tooltip whose text is the link's raw `href` target, shown
 * bare (no label/prefix). Reuses the shared tooltip element, positioning and
 * viewport clamp; unlike {@link showTooltip} it renders synchronously with no
 * content fetch.
 */
function showAnchorHint(anchor: HTMLAnchorElement): void {
    const href = anchor.getAttribute('href') || '';
    if (!href) return;

    activeTarget = anchor;
    activeRequestId++;

    const tip = createTooltip();
    // Compact single-line variant: drops the rich preview's fixed width/min-height.
    tip.classList.add('file-preview-tooltip--hint');
    tip.innerHTML =
        `<div class="file-preview-tooltip-body file-path-link-hint">${escapeHtml(href)}</div>`;
    tip.style.display = 'block';
    positionTooltip(anchor);

    // Brief pointer-events grace period so a hint rendered over the link does
    // not swallow an immediate click (mirrors showTooltip).
    if (tooltipEl) {
        tooltipEl.style.pointerEvents = 'none';
        setTimeout(() => {
            if (tooltipEl) tooltipEl.style.pointerEvents = '';
        }, 150);
    }
}

/** True when focus came from the keyboard, so mouse clicks do not pop the hint. */
function isKeyboardFocus(el: HTMLElement): boolean {
    try {
        return el.matches(':focus-visible');
    } catch {
        return true;
    }
}

function isMobile(): boolean {
    return (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) ||
        /Mobi|Android|iPhone|iPad|Touch/i.test(navigator.userAgent);
}

function initFilePathPreviewDelegation(): void {
    if (!isMobile()) {
        document.body.addEventListener('mouseover', (event) => {
            const target = findPathLink(event.target);
            if (!target) return;
            if (target.hasAttribute('data-no-preview-hover')) return;

            if (hideTimer) {
                clearTimeout(hideTimer);
                hideTimer = null;
            }
            if (activeTarget === target) return;

            if (hoverTimer) clearTimeout(hoverTimer);
            hoverTimer = setTimeout(() => {
                showTooltip(target);
            }, HOVER_DELAY_MS);
        });

        document.body.addEventListener('mouseout', (event) => {
            const target = findPathLink(event.target);
            if (!target) return;

            if (hoverTimer) {
                clearTimeout(hoverTimer);
                hoverTimer = null;
            }
            scheduleHide();
        });

        // Lightweight source hint for conversation-bubble `<a href>` links:
        // reveal the link's raw target on hover (mirrors the file-path preview
        // lifecycle above, but renders bare href text with no content fetch).
        document.body.addEventListener('mouseover', (event) => {
            const anchor = findChatAnchorForHint(event.target);
            if (!anchor) return;

            if (hideTimer) {
                clearTimeout(hideTimer);
                hideTimer = null;
            }
            if (activeTarget === anchor) return;

            if (hoverTimer) clearTimeout(hoverTimer);
            hoverTimer = setTimeout(() => {
                showAnchorHint(anchor);
            }, HOVER_DELAY_MS);
        });

        document.body.addEventListener('mouseout', (event) => {
            const anchor = findChatAnchorForHint(event.target);
            if (!anchor) return;

            if (hoverTimer) {
                clearTimeout(hoverTimer);
                hoverTimer = null;
            }
            scheduleHide();
        });

        // Keyboard users get the same source hint on focus; Escape dismisses it.
        document.body.addEventListener('focusin', (event) => {
            const anchor = findChatAnchorForHint(event.target);
            if (!anchor || !isKeyboardFocus(anchor)) return;
            if (hoverTimer) {
                clearTimeout(hoverTimer);
                hoverTimer = null;
            }
            if (hideTimer) {
                clearTimeout(hideTimer);
                hideTimer = null;
            }
            showAnchorHint(anchor);
        });

        document.body.addEventListener('focusout', (event) => {
            const anchor = findChatAnchorForHint(event.target);
            if (!anchor || activeTarget !== anchor) return;
            hideTooltip();
        });

        document.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape' || !activeTarget) return;
            if (!tooltipEl || tooltipEl.style.display === 'none') return;
            hideTooltip();
        });
    }

    // Keep links from navigating when rendered as anchors in markdown.
    document.body.addEventListener('click', (event) => {
        if (event.defaultPrevented) return;
        const target = findPathLink(event.target);
        if (!target) return;
        // Let browser handle Ctrl/Cmd+Click natively (open in new tab)
        const me = event as MouseEvent;
        if (me.ctrlKey || me.metaKey || me.shiftKey || me.altKey || me.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();

        openFilePathLink(target);
    });

    // Click delegation for goto-file buttons inside file preview tooltips.
    document.body.addEventListener('click', (event) => {
        const btn = (event.target as HTMLElement).closest('.file-preview-goto-btn');
        if (!btn) return;
        event.preventDefault();
        event.stopPropagation();
        const taskPath = btn.getAttribute('data-task-path');
        if (!taskPath) return;
        hideTooltip();
        window.dispatchEvent(new CustomEvent('coc-reveal-in-panel', {
            detail: { filePath: taskPath },
        }));
    });

    // Click-through fallback: if the tooltip covers the link and the user clicks
    // on the tooltip body (not a button/anchor), find the underlying .file-path-link
    // and open it.
    document.body.addEventListener('click', (event) => {
        if (!tooltipEl) return;
        const t = event.target as HTMLElement;
        if (!tooltipEl.contains(t)) return;
        if (t.closest('button, a, [role="button"]')) return;

        const x = (event as MouseEvent).clientX;
        const y = (event as MouseEvent).clientY;

        tooltipEl.style.display = 'none';
        const beneath = document.elementFromPoint(x, y);
        tooltipEl.style.display = 'block';

        const link = findPathLink(beneath);
        if (!link) return;

        event.preventDefault();
        event.stopPropagation();

        openFilePathLink(link);
    });

    // Clear the mousedown scroll-guard flag when the mouse button is released.
    // If the pointer already left the tooltip, schedule a hide after a short delay.
    document.addEventListener('mouseup', () => {
        if (!isScrollingTooltip) return;
        scheduleScrollEnd();
    });

    // Chat web links open in the right panel's browser tab when the desktop app
    // can host one; otherwise (or with a modifier key) the browser default runs.
    document.body.addEventListener('click', (event) => {
        const link = panelBrowserLinkFromClick(event as MouseEvent);
        if (!link?.closest('.chat-message')) return;
        if (!requestPanelBrowserTab(link.getAttribute('href')!)) return;
        event.preventDefault();
        event.stopPropagation();
    });

    // In-document `#anchor` links from the shared renderer scroll to the heading
    // inside their own markdown view; the router owns the location hash.
    document.body.addEventListener('click', (event) => {
        if (event.defaultPrevented || !(event.target instanceof Element)) return;
        const link = event.target.closest<HTMLAnchorElement>('a.md-anchor-link[data-anchor]');
        if (!link) return;
        event.preventDefault();
        const root = link.closest('.markdown-body') ?? document;
        const anchor = link.getAttribute('data-anchor') ?? '';
        const heading = anchor ? root.querySelector(`[id="${CSS.escape(anchor)}"]`) : null;
        heading?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
    });

    // Click delegation for markdown file links: `.md-link` spans from the shared
    // renderer, plus local `<a href>` links from chat's marked renderer.
    document.body.addEventListener('click', (event) => {
        if (event.defaultPrevented) return;
        const target = findMarkdownReferenceLink(event.target);
        if (!target) return;
        // Let browser handle Ctrl/Cmd+Click natively (open in new tab)
        const me = event as MouseEvent;
        if (me.ctrlKey || me.metaKey || me.shiftKey || me.altKey || me.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();

        const rawHref = readMarkdownHref(target);
        if (!rawHref) return;
        // A pasted file link may carry the dashboard origin; open it as a file.
        const href = recoverDashboardFileHref(rawHref) ?? rawHref;

        // External URLs — open using link-handler (may redirect to desktop app)
        if (isExternalFileReferenceHref(href)) {
            openLink(href, getLinkHandlersConfig());
            return;
        }

        // Canvas and artifact links open as a panel tab through the enclosing markdown
        // scope. Never fall back to the file resolver.
        const canvasLink = parseCanvasLink(href);
        if (canvasLink) {
            hideTooltip();
            target.dispatchEvent(new CustomEvent(OPEN_CANVAS_REFERENCE_EVENT, {
                bubbles: true, cancelable: true, detail: canvasLink,
            }));
            return;
        }

        openFileReference(target, fileReferenceFromMarkdownHref(target, href));
    });
}

const globalKey = '__COC_FILE_PATH_PREVIEW_DELEGATION__';
const globalWindow = window as any;
if (!globalWindow[globalKey]) {
    globalWindow[globalKey] = true;
    initFilePathPreviewDelegation();
}
