import { useState, useCallback, useRef, useEffect } from 'react';

export interface UseResizablePanelOptions {
    /**
     * Initial size of the panel in pixels. This is a width for horizontal
     * (`left`/`right`) panels and a height for vertical (`top`/`bottom`) panels.
     * Default: 320
     */
    initialWidth?: number;
    /** Minimum size of the panel in pixels. Default: 160 */
    minWidth?: number;
    /** Maximum size of the panel in pixels. Default: 600 */
    maxWidth?: number;
    /** localStorage key to persist the size. If set, the size is saved/restored. */
    storageKey?: string;
    /**
     * Which edge the resizable panel is anchored to. This determines both the
     * drag axis and the direction that grows the panel:
     * - 'left' (default): horizontal; drag right to widen a left-anchored panel.
     * - 'right': horizontal; drag left to widen a right-anchored panel.
     * - 'top': vertical; drag down to grow a top-anchored panel.
     * - 'bottom': vertical; drag up to grow a bottom-anchored panel.
     */
    direction?: 'left' | 'right' | 'top' | 'bottom';
    /**
     * Size in px of the space the panel is a share of (e.g. the measured width
     * of the row it splits). The persisted size is stored as a fraction of this
     * reference so the panel keeps its proportion when the window is resized.
     * Defaults to the viewport width (horizontal) or height (vertical).
     */
    relativeTo?: number;
}

export interface UseResizablePanelReturn {
    /**
     * Current size of the panel in px — a width for horizontal panels, a height
     * for vertical (`top`/`bottom`) panels.
     */
    width: number;
    /** Whether the user is currently dragging the resize handle. */
    isDragging: boolean;
    /** Attach to the resize handle element. */
    handleMouseDown: (e: React.MouseEvent) => void;
    /** Attach to the resize handle element for touch devices. */
    handleTouchStart: (e: React.TouchEvent) => void;
    resetWidth: () => void;
    /**
     * Apply a size in px without persisting to localStorage. Clamps to min/max.
     * Intended for computed defaults (e.g. proportional layout on first mount)
     * that should display immediately but not be treated as a user intent.
     */
    applySize: (px: number) => void;
    /**
     * Apply and persist a size in px (e.g. keyboard resizing). Clamps to
     * min/max. Persisted as a fraction of the reference size.
     */
    setSize: (px: number) => void;
}

/**
 * Persisted sizes are stored as a fraction (0, 1] of a reference size, so a
 * divider keeps its proportion when the window changes size. Values > 1 are
 * legacy absolute px from before this format and are migrated on first read.
 */
export type StoredPanelSize = { fraction: number } | { px: number };

export function parseStoredPanelSize(raw: string | null): StoredPanelSize | undefined {
    if (raw === null) return undefined;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
    return parsed <= 1 ? { fraction: parsed } : { px: parsed };
}

/** Round a fraction so stored values stay short but sub-pixel accurate. */
function formatFraction(fraction: number): string {
    return String(Math.round(Math.min(Math.max(fraction, 0.0001), 1) * 1e5) / 1e5);
}

/** Store `px` as a fraction of `reference` under `key`. No-op without a usable reference. */
export function writePanelSize(key: string, px: number, reference: number): void {
    if (!(reference > 0) || !(px > 0)) return;
    try { localStorage.setItem(key, formatFraction(px / reference)); } catch { /* ignore */ }
}

/**
 * Read a persisted panel size in px for the given reference size. A legacy px
 * value is returned as-is and rewritten as a fraction of `reference`
 * (one-time migration).
 */
export function readPersistedPanelSize(key: string | undefined, reference: number): number | undefined {
    if (!key) return undefined;
    let stored: StoredPanelSize | undefined;
    try { stored = parseStoredPanelSize(localStorage.getItem(key)); } catch { return undefined; }
    if (!stored) return undefined;
    if ('px' in stored) {
        writePanelSize(key, stored.px, reference);
        return stored.px;
    }
    return reference > 0 ? Math.round(stored.fraction * reference) : undefined;
}

function viewportSize(vertical: boolean): number {
    if (typeof window === 'undefined') return 0;
    return vertical ? window.innerHeight : window.innerWidth;
}

/** Live viewport width or height; updates on window resize. */
function useViewportSize(vertical: boolean): number {
    const [size, setSize] = useState(() => viewportSize(vertical));
    useEffect(() => {
        if (typeof window === 'undefined') return;
        const handler = () => setSize(viewportSize(vertical));
        handler();
        window.addEventListener('resize', handler);
        return () => window.removeEventListener('resize', handler);
    }, [vertical]);
    return size;
}

function clampWidth(width: number, minWidth: number, maxWidth: number): number {
    return Math.min(Math.max(width, minWidth), maxWidth);
}

export function useResizablePanel(options: UseResizablePanelOptions = {}): UseResizablePanelReturn {
    const {
        initialWidth = 320,
        minWidth = 160,
        maxWidth = 600,
        storageKey,
        direction = 'left',
        relativeTo,
    } = options;

    // `top`/`bottom` panels resize along the Y axis; `left`/`right` along X.
    const isVertical = direction === 'top' || direction === 'bottom';
    const viewport = useViewportSize(isVertical);
    const reference = relativeTo !== undefined && relativeTo > 0 ? relativeTo : viewport;

    const [width, setWidth] = useState(() => {
        const persisted = readPersistedPanelSize(storageKey, reference) ?? initialWidth;
        return clampWidth(persisted, minWidth, maxWidth);
    });
    const [isDragging, setIsDragging] = useState(false);
    const startCoordRef = useRef(0);
    const startWidthRef = useRef(0);
    const widthRef = useRef(width);
    widthRef.current = width;
    const referenceRef = useRef(reference);
    referenceRef.current = reference;
    // Set by applySize to tell the sync effect not to overwrite the computed
    // default on the same render cycle.
    const applySizeSkipSyncRef = useRef(false);
    // Computed default from applySize (never persisted). Used in place of
    // `initialWidth` while nothing is stored, so a window resize does not snap
    // the panel back to the constant default. Cleared on storage key change.
    const appliedDefaultRef = useRef<number | null>(null);
    const lastStorageKeyRef = useRef(storageKey);

    // A drag away from the anchored edge grows the panel: dragging right/down
    // grows a left/top panel (+delta), dragging left/up grows a right/bottom
    // panel (−delta).
    const growSign = direction === 'right' || direction === 'bottom' ? -1 : 1;

    const persist = useCallback((px: number) => {
        if (storageKey) writePanelSize(storageKey, px, referenceRef.current);
    }, [storageKey]);

    const onMove = useCallback((clientCoord: number) => {
        const rawDelta = clientCoord - startCoordRef.current;
        const delta = growSign * rawDelta;
        const newWidth = clampWidth(startWidthRef.current + delta, minWidth, maxWidth);
        widthRef.current = newWidth;
        setWidth(newWidth);
    }, [minWidth, maxWidth, growSign]);

    const onEnd = useCallback(() => {
        setIsDragging(false);
        // Only a real user gesture records a size, as a share of the reference.
        appliedDefaultRef.current = null;
        persist(widthRef.current);
    }, [persist]);

    // Re-derive the px size from storage whenever the inputs change: a
    // workspace switch (new key), new limits, or a new reference size (window
    // or container resize), so the stored fraction scales with the layout.
    useEffect(() => {
        if (isDragging) return;
        const keyChanged = lastStorageKeyRef.current !== storageKey;
        lastStorageKeyRef.current = storageKey;
        if (applySizeSkipSyncRef.current) {
            applySizeSkipSyncRef.current = false;
            return;
        }
        if (keyChanged) appliedDefaultRef.current = null;
        const fallback = appliedDefaultRef.current ?? initialWidth;
        const persisted = readPersistedPanelSize(storageKey, reference) ?? fallback;
        setWidth(clampWidth(persisted, minWidth, maxWidth));
        // isDragging is deliberately not a dependency: ending a drag must not
        // re-read storage (it was just written from the same width).
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [initialWidth, maxWidth, minWidth, storageKey, reference]);

    // Global mouse/touch listeners while dragging
    useEffect(() => {
        if (!isDragging) return;

        // While dragging, cover the viewport with a transparent overlay so the
        // pointer stays over the main document the whole time. Without it, a
        // drag that crosses an <iframe> (e.g. the canvas panel) stalls: the
        // iframe is a separate document that swallows `mousemove`, so the drag
        // only tracks while the cursor is exactly over the thin resize handle.
        // The overlay keeps pointer events flowing regardless of what sits
        // underneath, and gives a consistent resize cursor across the window.
        const overlay = document.createElement('div');
        overlay.setAttribute('data-resize-overlay', '');
        overlay.style.position = 'fixed';
        overlay.style.inset = '0';
        overlay.style.zIndex = '9999';
        overlay.style.cursor = isVertical ? 'row-resize' : 'col-resize';
        overlay.style.userSelect = 'none';
        document.body.appendChild(overlay);

        const handleMouseMove = (e: MouseEvent) => {
            e.preventDefault();
            onMove(isVertical ? e.clientY : e.clientX);
        };
        const handleMouseUp = () => onEnd();
        const handleTouchMove = (e: TouchEvent) => {
            if (e.touches.length === 1) {
                e.preventDefault();
                onMove(isVertical ? e.touches[0].clientY : e.touches[0].clientX);
            }
        };
        const handleTouchEnd = () => onEnd();

        document.addEventListener('mousemove', handleMouseMove);
        document.addEventListener('mouseup', handleMouseUp);
        document.addEventListener('touchmove', handleTouchMove, { passive: false });
        document.addEventListener('touchend', handleTouchEnd);

        return () => {
            document.removeEventListener('mousemove', handleMouseMove);
            document.removeEventListener('mouseup', handleMouseUp);
            document.removeEventListener('touchmove', handleTouchMove);
            document.removeEventListener('touchend', handleTouchEnd);
            overlay.remove();
        };
    }, [isDragging, onMove, onEnd, isVertical]);

    const handleMouseDown = useCallback((e: React.MouseEvent) => {
        e.preventDefault();
        startCoordRef.current = isVertical ? e.clientY : e.clientX;
        startWidthRef.current = width;
        setIsDragging(true);
    }, [width, isVertical]);

    const handleTouchStart = useCallback((e: React.TouchEvent) => {
        if (e.touches.length !== 1) return;
        startCoordRef.current = isVertical ? e.touches[0].clientY : e.touches[0].clientX;
        startWidthRef.current = width;
        setIsDragging(true);
    }, [width, isVertical]);

    const resetWidth = useCallback(() => {
        appliedDefaultRef.current = null;
        setWidth(clampWidth(initialWidth, minWidth, maxWidth));
        if (storageKey) {
            try { localStorage.removeItem(storageKey); } catch { /* ignore */ }
        }
    }, [initialWidth, minWidth, maxWidth, storageKey]);

    const applySize = useCallback((px: number) => {
        applySizeSkipSyncRef.current = true;
        const next = clampWidth(px, minWidth, maxWidth);
        appliedDefaultRef.current = next;
        setWidth(next);
    }, [minWidth, maxWidth]);

    const setSize = useCallback((px: number) => {
        const next = clampWidth(px, minWidth, maxWidth);
        // A no-op press against a clamp (e.g. ArrowRight at the max) must not
        // overwrite the stored preference with the clamped size.
        if (next === widthRef.current && appliedDefaultRef.current === null) return;
        appliedDefaultRef.current = null;
        widthRef.current = next;
        setWidth(next);
        persist(next);
    }, [minWidth, maxWidth, persist]);

    return { width, isDragging, handleMouseDown, handleTouchStart, resetWidth, applySize, setSize };
}
