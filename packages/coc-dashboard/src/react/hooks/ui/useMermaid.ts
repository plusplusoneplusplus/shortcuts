/** useMermaid — lazy-loads mermaid.js from CDN and renders diagrams. */

import { useEffect, useRef } from 'react';
import { escapeHtmlText as escapeHtmlForMermaid } from '@plusplusoneplusplus/tiptap-kit/html';
import { applyMermaidTheme, ensureMermaid, getMermaidRuntime } from '@plusplusoneplusplus/tiptap-kit/mermaid';
import { tr } from '../../../i18n';
import { mountRunCode, releaseRunCode } from '../../shared/run-code/RunCode';

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;
/** Horizontal padding of `.task-mermaid-svg-wrapper` (16px each side). */
const WRAPPER_PADDING = 32;

function buildToolbarHTML(): string {
    return '<div class="task-mermaid-toolbar">' +
        '<button class="task-mermaid-btn task-mermaid-toggle" title="' + tr('servers.toggleSourcePreview') + '">' + tr('servers.source') + '</button>' +
        '<button class="task-mermaid-btn task-mermaid-zoom-out" title="' + tr('servers.zoomOut') + '">−</button>' +
        '<span class="task-mermaid-zoom-level">100%</span>' +
        '<button class="task-mermaid-btn task-mermaid-zoom-in" title="' + tr('servers.zoomIn') + '">+</button>' +
        '<button class="task-mermaid-btn task-mermaid-zoom-actual" title="' + tr('servers.actualSize100') + '">1:1</button>' +
        '<button class="task-mermaid-btn task-mermaid-zoom-fit" title="' + tr('servers.fitToWidth') + '">' + tr('servers.fit') + '</button>' +
        '<button class="task-mermaid-btn task-mermaid-fullscreen-toggle" title="' + tr('servers.fullScreen') + '">⤢</button>' +
        '<button class="task-mermaid-btn task-mermaid-open-panel" title="' + tr('servers.openInSidePanel') + '" hidden>' + tr('servers.openInPanel') + '</button>' +
        '<button class="task-mermaid-btn task-mermaid-collapse" title="' + tr('common.collapse') + '">▼</button>' +
        '</div>';
}

function transformContainer(container: HTMLElement): void {
    if (container.getAttribute('data-mermaid-transformed')) return;

    const sourceEl = container.querySelector('.mermaid-source code');
    const source = sourceEl?.textContent || '';
    if (!source.trim()) return;

    const contentDiv = container.querySelector('.mermaid-content') as HTMLElement;
    if (!contentDiv) return;

    container.setAttribute('data-mermaid-transformed', '1');

    // Controls sit on the header's right so title and toolbar share one row.
    const header = container.querySelector('.mermaid-header');
    if (header) {
        header.insertAdjacentHTML('beforeend', buildToolbarHTML());
    }

    contentDiv.innerHTML =
        '<div class="task-mermaid-viewport">' +
            '<div class="task-mermaid-svg-wrapper">' +
                '<pre class="mermaid">' + escapeHtmlForMermaid(source) + '</pre>' +
            '</div>' +
        '</div>' +
        '<div class="task-mermaid-source-view" style="display:none;">' +
            '<pre><code>' + escapeHtmlForMermaid(source) + '</code></pre>' +
        '</div>';
}

/**
 * Natural (unscaled) size of a rendered diagram. Mermaid emits `width="100%"`
 * plus `max-width` for most diagram types, which collapses to the 300px SVG
 * fallback inside a shrink-to-fit wrapper, so the viewBox is the source of truth.
 */
export function getMermaidNaturalSize(svg: SVGSVGElement): { width: number; height: number } | null {
    const parts = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        return { width: parts[2], height: parts[3] };
    }
    const width = parseFloat(svg.getAttribute('width') || '');
    const height = parseFloat(svg.getAttribute('height') || '');
    if (width > 0 && height > 0 && !/%/.test(svg.getAttribute('width') || '')) {
        return { width, height };
    }
    return null;
}

/** Scale that fits `naturalWidth` into the viewport; never enlarges. 1 when the viewport has no width yet. */
export function getMermaidFitScale(naturalWidth: number, viewportWidth: number): number {
    const available = viewportWidth - WRAPPER_PADDING;
    if (naturalWidth <= 0 || available <= 0) return 1;
    return Math.max(MIN_ZOOM, Math.min(1, available / naturalWidth));
}

/**
 * Zoom resizes the SVG itself (not a CSS transform), so the viewport grows with
 * the diagram up to its max-height and scrolls past it.
 */
function setupZoomPan(container: HTMLElement): void {
    const viewport = container.querySelector('.task-mermaid-viewport') as HTMLElement | null;
    const svg = container.querySelector('.task-mermaid-svg-wrapper svg') as SVGSVGElement | null;
    if (!viewport || !svg) return;
    const natural = getMermaidNaturalSize(svg);
    if (!natural) return;

    svg.removeAttribute('width');
    svg.removeAttribute('height');
    svg.style.maxWidth = 'none';

    // One-finger scroll stays native; two-finger pinch zooms the diagram.
    viewport.style.touchAction = 'pan-x pan-y';

    let scale = 1;
    const setScale = (next: number, anchor?: { x: number; y: number }) => {
        next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next));
        const ratio = next / scale;
        const ax = anchor?.x ?? viewport.clientWidth / 2;
        const ay = anchor?.y ?? viewport.clientHeight / 2;
        const left = (viewport.scrollLeft + ax) * ratio - ax;
        const top = (viewport.scrollTop + ay) * ratio - ay;
        scale = next;
        svg.style.width = natural.width * scale + 'px';
        svg.style.height = natural.height * scale + 'px';
        viewport.scrollLeft = left;
        viewport.scrollTop = top;
        const display = container.querySelector('.task-mermaid-zoom-level');
        if (display) display.textContent = Math.round(scale * 100) + '%';
    };
    const fit = () => setScale(getMermaidFitScale(natural.width, viewport.clientWidth));
    fit();

    const onClick = (selector: string, handler: () => void) => {
        container.querySelector(selector)?.addEventListener('click', (e) => {
            e.stopPropagation();
            handler();
        });
    };
    onClick('.task-mermaid-zoom-in', () => setScale(scale + ZOOM_STEP));
    onClick('.task-mermaid-zoom-out', () => setScale(scale - ZOOM_STEP));
    onClick('.task-mermaid-zoom-actual', () => setScale(1));
    onClick('.task-mermaid-zoom-fit', fit);

    const fullscreenBtn = container.querySelector('.task-mermaid-fullscreen-toggle') as HTMLElement | null;
    const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setFullscreen(false);
    };
    const setFullscreen = (on: boolean) => {
        container.classList.toggle('task-mermaid-fullscreen', on);
        if (fullscreenBtn) {
            fullscreenBtn.textContent = on ? '✕' : '⤢';
            fullscreenBtn.title = on ? tr('servers.exitFullScreenEsc') : tr('servers.fullScreen');
        }
        if (on) document.addEventListener('keydown', onKeyDown);
        else document.removeEventListener('keydown', onKeyDown);
        fit();
    };
    onClick('.task-mermaid-fullscreen-toggle', () =>
        setFullscreen(!container.classList.contains('task-mermaid-fullscreen')));

    viewport.addEventListener('wheel', (e: WheelEvent) => {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        e.stopPropagation();
        const rect = viewport.getBoundingClientRect();
        setScale(scale + (e.deltaY > 0 ? -ZOOM_STEP : ZOOM_STEP), {
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
        });
    }, { passive: false });

    // Mouse drag scrolls the viewport.
    let drag: { x: number; y: number; left: number; top: number } | null = null;
    viewport.addEventListener('mousedown', (e: MouseEvent) => {
        if (e.button !== 0) return;
        drag = { x: e.clientX, y: e.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
        viewport.classList.add('task-mermaid-dragging');
        e.preventDefault();
    });
    document.addEventListener('mousemove', (e: MouseEvent) => {
        if (!drag) return;
        viewport.scrollLeft = drag.left - (e.clientX - drag.x);
        viewport.scrollTop = drag.top - (e.clientY - drag.y);
    });
    document.addEventListener('mouseup', () => {
        if (!drag) return;
        drag = null;
        viewport.classList.remove('task-mermaid-dragging');
    });

    let pinch: { distance: number; scale: number } | null = null;
    const touchDistance = (t: TouchList) =>
        Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    viewport.addEventListener('touchstart', (e: TouchEvent) => {
        if (e.touches.length !== 2) return;
        e.preventDefault();
        pinch = { distance: touchDistance(e.touches), scale };
    }, { passive: false });
    viewport.addEventListener('touchmove', (e: TouchEvent) => {
        if (e.touches.length !== 2 || !pinch || pinch.distance === 0) return;
        e.preventDefault();
        setScale(pinch.scale * (touchDistance(e.touches) / pinch.distance));
    }, { passive: false });
    viewport.addEventListener('touchend', () => {
        pinch = null;
    });
}

function setupSourceToggle(container: HTMLElement): void {
    const toggleBtn = container.querySelector('.task-mermaid-toggle') as HTMLElement | null;
    const viewport = container.querySelector('.task-mermaid-viewport') as HTMLElement | null;
    const sourceView = container.querySelector('.task-mermaid-source-view') as HTMLElement | null;
    if (!toggleBtn || !viewport || !sourceView) return;

    toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const showingSource = sourceView.style.display !== 'none';
        if (showingSource) {
            sourceView.style.display = 'none';
            viewport.style.display = '';
            toggleBtn.textContent = tr('servers.source');
        } else {
            viewport.style.display = 'none';
            sourceView.style.display = '';
            toggleBtn.textContent = tr('servers.preview');
        }
    });
}

function setupCollapse(container: HTMLElement): void {
    const collapseBtn = container.querySelector('.task-mermaid-collapse') as HTMLElement | null;
    const contentDiv = container.querySelector('.mermaid-content') as HTMLElement | null;
    if (!collapseBtn || !contentDiv) return;

    collapseBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const collapsed = contentDiv.style.display === 'none';
        if (collapsed) {
            contentDiv.style.display = '';
            collapseBtn.textContent = '▼';
            collapseBtn.title = tr('common.collapse');
        } else {
            contentDiv.style.display = 'none';
            collapseBtn.textContent = '▶';
            collapseBtn.title = tr('common.expand');
        }
    });
}

/** Opens one diagram's source elsewhere (the right panel); null hides the button. */
export type MermaidOpenHandler = (source: string) => void;

function syncOpenButtons(root: HTMLElement, visible: boolean): void {
    root.querySelectorAll<HTMLElement>('.task-mermaid-open-panel').forEach((btn) => {
        btn.hidden = !visible;
    });
}

function setupOpenInPanel(container: HTMLElement, getOpenHandler: () => MermaidOpenHandler | null): void {
    const btn = container.querySelector('.task-mermaid-open-panel') as HTMLElement | null;
    const source = container.querySelector('.task-mermaid-source-view code')?.textContent ?? '';
    btn?.addEventListener('click', (e) => {
        e.stopPropagation();
        getOpenHandler()?.(source);
    });
}

function setupRunCode(container: HTMLElement): void {
    const viewport = container.querySelector<HTMLElement>('.task-mermaid-viewport');
    const source = container.querySelector('.task-mermaid-source-view code')?.textContent ?? '';
    if (viewport) mountRunCode(viewport, 'mermaid', source);
}

async function initMermaid(root: HTMLElement, getOpenHandler: () => MermaidOpenHandler | null = () => null): Promise<void> {
    const containers = root.querySelectorAll('.mermaid-container:not([data-mermaid-ready])');
    if (containers.length === 0) return;

    containers.forEach((c) => transformContainer(c as HTMLElement));
    releaseRunCode();
    syncOpenButtons(root, getOpenHandler() !== null);

    try {
        await ensureMermaid();
    } catch {
        containers.forEach((c) => {
            const preview = c.querySelector('.task-mermaid-viewport');
            if (preview) {
                preview.innerHTML = '<div class="task-mermaid-error">' + tr('servers.failedToLoadDiagramRenderer') + '</div>';
            }
        });
        return;
    }

    const mermaidPres = root.querySelectorAll('.mermaid-container:not([data-mermaid-ready]) .mermaid');
    if (mermaidPres.length > 0) {
        const runtime = getMermaidRuntime();
        if (!runtime) throw new Error(tr('servers.mermaidRuntimeUnavailableAfterLoad'));
        await runtime.run({ nodes: mermaidPres });
    }

    containers.forEach((c) => {
        const el = c as HTMLElement;
        // Two passes can wait for Mermaid at once; only the first sets the diagram up.
        if (el.getAttribute('data-mermaid-ready')) return;
        el.setAttribute('data-mermaid-ready', '1');
        setupZoomPan(el);
        setupSourceToggle(el);
        setupCollapse(el);
        setupOpenInPanel(el, getOpenHandler);
        setupRunCode(el);
    });
}

// ── Hook ───────────────────────────────────────────────────────────────

export function useMermaid(
    rootRef: React.RefObject<HTMLElement | null>,
    contentKey?: unknown,
    onOpenInPanel: MermaidOpenHandler | null = null,
): void {
    const initDone = useRef(false);
    const openHandlerRef = useRef(onOpenInPanel);
    openHandlerRef.current = onOpenInPanel;
    const getOpenHandler = () => openHandlerRef.current;
    const canOpen = onOpenInPanel !== null;

    useEffect(() => {
        const el = rootRef.current;
        if (!el) return;
        initDone.current = false;

        initMermaid(el, getOpenHandler).then(() => {
            initDone.current = true;
        }).catch(() => { /* error already shown in container */ });
    }, [rootRef.current, contentKey]);

    useEffect(() => releaseRunCode, []);

    // The panel host can appear or go away without a content change.
    useEffect(() => {
        if (rootRef.current) syncOpenButtons(rootRef.current, canOpen);
    }, [rootRef.current, contentKey, canOpen]);

    // Theme change observer
    useEffect(() => {
        const observer = new MutationObserver((mutations) => {
            for (const m of mutations) {
                if (m.attributeName === 'data-theme') {
                    applyMermaidTheme();
                    const el = rootRef.current;
                    if (el && initDone.current) {
                        el.querySelectorAll('.mermaid-container[data-mermaid-ready]').forEach(c => {
                            c.removeAttribute('data-mermaid-ready');
                            c.removeAttribute('data-mermaid-transformed');
                        });
                        initMermaid(el, getOpenHandler).catch(() => {});
                    }
                    break;
                }
            }
        });
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        return () => observer.disconnect();
    }, [rootRef]);
}
