/**
 * CoC Desktop — screenshot capture + annotate: shared, Electron-free helpers.
 *
 * This module is the single source of truth for the capture feature's constants
 * and pure logic, kept import-free of `electron` (like `find-in-page.ts`) so it
 * runs under plain Node/vitest. The Electron glue — registering the accelerator,
 * capturing the display, and opening the overlay / annotation windows — lives in
 * `screenshot-capture-host.ts`.
 *
 * Behaviour layers in by acceptance criterion:
 *   - AC-01: the global accelerator constant + register/unregister helpers.  ← here
 *   - AC-02: fullscreen drag-to-crop overlay (crop-rect math + overlay page).
 *   - AC-03: the custom `<canvas>` annotation window (editor page + PNG export).
 *   - AC-04: the three-sink finish (clipboard + chat-attach + save-file).
 */

import { tr } from './i18n';

/**
 * AC-01: the default system-wide accelerator that starts the capture flow. A
 * single constant (no rebind UI yet — out of scope). `Shift+2` deliberately
 * avoids the macOS system screenshot shortcuts (Cmd+Shift+3/4/5). If a real
 * conflict is found on a target platform, pick the next free combo and note it
 * in the Ralph progress journal.
 */
export const SCREENSHOT_ACCELERATOR = 'CommandOrControl+Shift+2';

/**
 * The structural slice of Electron's `globalShortcut` module this feature needs.
 * Depending on the shape (not the concrete module) keeps this file Electron-free
 * and lets the register/unregister helpers be unit-tested with a plain mock.
 */
export interface GlobalShortcutLike {
    register(accelerator: string, callback: () => void): boolean;
    unregisterAll(): void;
}

/** Options for {@link registerScreenshotShortcut}. */
export interface RegisterScreenshotShortcutOptions {
    /** The accelerator to bind. Defaults to {@link SCREENSHOT_ACCELERATOR}. */
    accelerator?: string;
    /** Invoked (on the main process) each time the accelerator is pressed. */
    onTrigger: () => void;
    /** Optional sink for a human-readable warning when registration fails. */
    onWarn?: (message: string) => void;
}

/**
 * AC-01: register the capture accelerator via Electron's `globalShortcut`.
 *
 * Registration can fail when the combo is already claimed by the OS or another
 * app; Electron signals that by returning `false` (and can throw on some
 * platforms). Either way this must NEVER crash the app — it logs a warning
 * through `onWarn` and returns `false`, letting the caller carry on. Returns
 * `true` only when the accelerator is now bound to `onTrigger`.
 */
export function registerScreenshotShortcut(
    globalShortcut: GlobalShortcutLike,
    options: RegisterScreenshotShortcutOptions,
): boolean {
    const accelerator = options.accelerator ?? SCREENSHOT_ACCELERATOR;
    try {
        const registered = globalShortcut.register(accelerator, options.onTrigger);
        if (!registered) {
            options.onWarn?.(
                `[coc-desktop] screenshot shortcut ${accelerator} could not be registered ` +
                    `(already in use by the OS or another app); capture disabled`,
            );
        }
        return registered;
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        options.onWarn?.(
            `[coc-desktop] screenshot shortcut ${accelerator} registration failed: ${message}`,
        );
        return false;
    }
}

/**
 * AC-01: release the capture accelerator. Called on `will-quit`; because the
 * capture shortcut is the app's only global accelerator, `unregisterAll` is the
 * idiomatic (Electron-recommended) teardown and cannot clobber anything else.
 */
export function unregisterScreenshotShortcut(globalShortcut: GlobalShortcutLike): void {
    globalShortcut.unregisterAll();
}

// ─── AC-02: capture + drag-to-crop overlay ──────────────────────────────────
//
// The Electron glue (capturing the display, opening the overlay window, cropping
// the NativeImage) lives in `screenshot-capture-host.ts`. Everything here is
// pure and unit-tested: the IPC channel constants, the crop-rect math, the
// macOS permission gate, and the overlay page (HTML + injected script).

/**
 * IPC channel: main → overlay renderer, carrying the frozen screenshot data URL
 * and the overlay's CSS dimensions so the page can paint the frame to crop.
 */
export const SCREENSHOT_OVERLAY_INIT_CHANNEL = 'coc-desktop:screenshot-overlay-init';
/** IPC channel: overlay renderer → main, "the user selected this crop rectangle". */
export const SCREENSHOT_CROP_CHANNEL = 'coc-desktop:screenshot-crop';
/** IPC channel: overlay renderer → main, "cancel the capture (ESC / right-click)". */
export const SCREENSHOT_CANCEL_CHANNEL = 'coc-desktop:screenshot-cancel';

/** A point in the overlay's CSS pixel space (drag start / current cursor). */
export interface Point {
    x: number;
    y: number;
}

/** A width/height in pixels — the overlay bounds or an image's device size. */
export interface PixelSize {
    width: number;
    height: number;
}

/** An integer crop rectangle (top-left origin) in a single pixel space. */
export interface CropRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** Payload of {@link SCREENSHOT_OVERLAY_INIT_CHANNEL}. */
export interface OverlayInitPayload {
    /** The frozen screenshot of the display under the cursor, as a PNG data URL. */
    imageDataUrl: string;
    /** Overlay CSS width (== the display's DIP width). */
    width: number;
    /** Overlay CSS height (== the display's DIP height). */
    height: number;
}

/**
 * AC-02: normalize a drag (start → end) into an integer crop rectangle, clamped
 * to the overlay bounds. Returns `null` for a zero-area selection (a click, or a
 * drag collapsed to a line) so callers can ignore it rather than crop nothing.
 *
 * Coordinates are in the overlay's CSS pixel space (which equals the captured
 * display's DIP size); the host scales the result to device pixels with
 * {@link scaleCropRect} before cropping the full-resolution image.
 *
 * Kept dependency-free (Math only) so it is both unit-tested here AND embedded
 * verbatim into the overlay page script (via `.toString()`), giving the live
 * selection outline and the final crop identical math.
 */
export function normalizeCropRect(start: Point, end: Point, bounds: PixelSize): CropRect | null {
    const left = Math.max(0, Math.min(Math.min(start.x, end.x), bounds.width));
    const top = Math.max(0, Math.min(Math.min(start.y, end.y), bounds.height));
    const right = Math.max(0, Math.min(Math.max(start.x, end.x), bounds.width));
    const bottom = Math.max(0, Math.min(Math.max(start.y, end.y), bounds.height));
    const width = Math.round(right - left);
    const height = Math.round(bottom - top);
    if (width < 1 || height < 1) {
        return null;
    }
    return { x: Math.round(left), y: Math.round(top), width: width, height: height };
}

/**
 * AC-02: scale a CSS-space crop rectangle to device pixels for cropping the
 * full-resolution capture (whose size is display size × `scaleFactor`). A
 * non-positive scale falls back to 1; width/height never round below 1 px.
 */
export function scaleCropRect(rect: CropRect, scale: number): CropRect {
    const factor = scale > 0 ? scale : 1;
    return {
        x: Math.round(rect.x * factor),
        y: Math.round(rect.y * factor),
        width: Math.max(1, Math.round(rect.width * factor)),
        height: Math.max(1, Math.round(rect.height * factor)),
    };
}

/** Electron's `systemPreferences.getMediaAccessStatus` return values. */
export type MediaAccessStatus = 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown';

/** Result of {@link resolveScreenCaptureAccess}: whether to proceed, else why not. */
export interface ScreenCaptureAccess {
    /** True when capture may proceed; false means show `message` and bail. */
    allowed: boolean;
    /** User-facing headline shown when capture is blocked. */
    message?: string;
    /** Supporting detail (how to grant permission). */
    detail?: string;
    /** True when the caller should offer to open the OS privacy settings. */
    openSettings?: boolean;
}

/**
 * AC-02 (macOS permission gate): decide whether screen capture may proceed.
 *
 * Only macOS gates full-resolution screen capture behind a Screen Recording
 * permission Electron can query; without it `desktopCapturer` yields a black
 * frame. So on macOS we require `getMediaAccessStatus('screen') === 'granted'`
 * and otherwise return a clear message + a prompt to open System Settings,
 * rather than silently capturing black. Every other platform is always allowed.
 *
 * Pure (no `electron`, no `process`) so the permission branch is unit-testable.
 */
export function resolveScreenCaptureAccess(
    platform: NodeJS.Platform,
    status?: MediaAccessStatus | string,
): ScreenCaptureAccess {
    if (platform !== 'darwin') {
        return { allowed: true };
    }
    if (status === 'granted') {
        return { allowed: true };
    }
    return {
        allowed: false,
        message: tr('screenshot.needsPermission'),
        detail: tr('screenshot.grantAccess'),
        openSettings: true,
    };
}

/**
 * AC-02: build the script that drives the overlay page (running in the overlay's
 * own frameless window with the standard preload bridge). Separated from
 * {@link buildOverlayHtml} so tests can drive it against DOM/window stubs.
 *
 * Flow: receive the frozen shot via `cocDesktop.screenshot.onOverlayInit`, paint
 * it, then track a left-button drag into a live selection outline (dimensions
 * label included) using the SAME {@link normalizeCropRect} as the host. Mouse-up
 * on a real region sends the crop; a zero-area drag is ignored (overlay stays
 * open); ESC and right-click cancel with no side effects.
 */
export function buildOverlayPageScript(): string {
    // NOTE: this string runs in the overlay page's context, NOT here. Keep it
    // free of TypeScript syntax and of backticks / ${...} (other than the single
    // normalizeCropRect interpolation below, which embeds compiled JS).
    return `(function () {
  var api = window.cocDesktop && window.cocDesktop.screenshot;
  if (!api) { return; }

  var normalizeCropRect = ${normalizeCropRect.toString()};

  var img = document.getElementById('screenshot-overlay-image');
  var mask = document.getElementById('screenshot-overlay-mask');
  var selection = document.getElementById('screenshot-overlay-selection');
  var dimLabel = document.getElementById('screenshot-overlay-dimensions');
  var hint = document.getElementById('screenshot-overlay-hint');

  var dragStart = null;
  var finished = false;

  function overlayBounds() {
    return { width: window.innerWidth, height: window.innerHeight };
  }

  function reset() {
    dragStart = null;
    if (mask) { mask.style.display = 'block'; }
    if (hint) { hint.style.display = 'block'; }
    if (selection) { selection.style.display = 'none'; }
    if (dimLabel) { dimLabel.style.display = 'none'; }
  }

  function drawSelection(rect) {
    if (!selection || !dimLabel) { return; }
    selection.style.display = 'block';
    selection.style.left = rect.x + 'px';
    selection.style.top = rect.y + 'px';
    selection.style.width = rect.width + 'px';
    selection.style.height = rect.height + 'px';
    dimLabel.style.display = 'block';
    dimLabel.textContent = rect.width + ' \\u00d7 ' + rect.height;
    var labelTop = rect.y - 24;
    if (labelTop < 4) { labelTop = rect.y + 4; }
    dimLabel.style.left = rect.x + 'px';
    dimLabel.style.top = labelTop + 'px';
  }

  function cancel() {
    if (finished) { return; }
    finished = true;
    api.cancel();
  }

  function finish(rect) {
    if (finished) { return; }
    finished = true;
    api.crop(rect);
  }

  if (api.onOverlayInit) {
    api.onOverlayInit(function (payload) {
      if (payload && payload.imageDataUrl && img) {
        img.src = payload.imageDataUrl;
      }
    });
  }

  window.addEventListener('mousedown', function (e) {
    if (e.button !== 0) { return; }
    dragStart = { x: e.clientX, y: e.clientY };
    if (mask) { mask.style.display = 'none'; }
    if (hint) { hint.style.display = 'none'; }
  });

  window.addEventListener('mousemove', function (e) {
    if (!dragStart) { return; }
    var rect = normalizeCropRect(dragStart, { x: e.clientX, y: e.clientY }, overlayBounds());
    if (rect) { drawSelection(rect); }
  });

  window.addEventListener('mouseup', function (e) {
    if (e.button !== 0 || !dragStart) { return; }
    var start = dragStart;
    var rect = normalizeCropRect(start, { x: e.clientX, y: e.clientY }, overlayBounds());
    if (!rect) { reset(); return; }
    finish(rect);
  });

  window.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { e.preventDefault(); cancel(); }
  });

  window.addEventListener('contextmenu', function (e) {
    e.preventDefault();
    cancel();
  });
})();`;
}

/**
 * AC-02: the full HTML document for the overlay window, loaded as a data: URL
 * (self-contained inline styles — the window has no access to the SPA's CSS).
 * The frozen screenshot fills the window; a dim mask darkens it until a drag
 * begins, then the selection's giant box-shadow dims everything OUTSIDE the
 * crop so the chosen region reads crisp. Embeds {@link buildOverlayPageScript}.
 */
export function buildOverlayHtml(): string {
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden;
    background: transparent; cursor: crosshair;
    user-select: none; -webkit-user-select: none;
  }
  #screenshot-overlay-image {
    position: fixed; inset: 0; width: 100vw; height: 100vh;
    object-fit: fill; pointer-events: none; -webkit-user-drag: none;
  }
  #screenshot-overlay-mask {
    position: fixed; inset: 0; background: rgba(0, 0, 0, 0.45); pointer-events: none;
  }
  #screenshot-overlay-selection {
    position: fixed; display: none; box-sizing: border-box;
    border: 1px solid #4ea1ff; background: transparent; pointer-events: none;
    box-shadow: 0 0 0 100000px rgba(0, 0, 0, 0.45);
  }
  #screenshot-overlay-dimensions {
    position: fixed; display: none; padding: 2px 6px; border-radius: 4px;
    font: 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    color: #e6edf3; background: #161b22; border: 1px solid #30363d; pointer-events: none;
  }
  #screenshot-overlay-hint {
    position: fixed; left: 50%; top: 24px; transform: translateX(-50%);
    padding: 6px 12px; border-radius: 6px;
    font: 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    color: #e6edf3; background: rgba(22, 27, 34, 0.9); border: 1px solid #30363d;
    pointer-events: none;
  }
</style>
</head>
<body>
  <img id="screenshot-overlay-image" alt="">
  <div id="screenshot-overlay-mask"></div>
  <div id="screenshot-overlay-selection"></div>
  <div id="screenshot-overlay-dimensions"></div>
  <div id="screenshot-overlay-hint">${tr('screenshot.dragHint')}</div>
  <script>${buildOverlayPageScript()}</script>
</body>
</html>`;
}

// ─── AC-03: custom `<canvas>` annotation window ─────────────────────────────
//
// The cropped image opens in a dedicated, resizable Electron window (opened by
// `screenshot-capture-host.ts`) rendering a CUSTOM HTML5 `<canvas>` drawing
// surface — deliberately NOT Excalidraw (see the goal). Everything testable
// lives here: the IPC channel constants, the annotation model, the drawing /
// compositing logic, the flattened-PNG export, and the editor page builders.

/**
 * IPC channel: main → annotation editor, carrying the cropped image (as a PNG
 * data URL) and its device-pixel dimensions so the editor's canvas resolution
 * matches the full-resolution crop.
 */
export const SCREENSHOT_ANNOTATE_INIT_CHANNEL = 'coc-desktop:screenshot-annotate-init';
/** IPC channel: annotation editor → main, "Done" — carries the flattened PNG data URL. */
export const SCREENSHOT_ANNOTATE_DONE_CHANNEL = 'coc-desktop:screenshot-annotate-done';
/** IPC channel: annotation editor → main, "Cancel" — discard the annotation. */
export const SCREENSHOT_ANNOTATE_CANCEL_CHANNEL = 'coc-desktop:screenshot-annotate-cancel';
/**
 * IPC channel: annotation editor → main, "Save" — carries the flattened PNG data
 * URL for an on-demand Save-As (AC-03). Deliberately separate from
 * {@link SCREENSHOT_ANNOTATE_DONE_CHANNEL}: saving is no longer part of finishing,
 * and it leaves the editor OPEN so the user can keep annotating (or save again).
 */
export const SCREENSHOT_ANNOTATE_SAVE_CHANNEL = 'coc-desktop:screenshot-annotate-save';

/**
 * Top inset (CSS px) reserved for the editor's floating toolbar pill.
 *
 * The toolbar no longer occupies a full-width bar the stage sits below — it is a
 * rounded pill floating OVER the image (AC-01). The stage is full-height, so this
 * constant survives purely as the reserved inset: `fitAnnotationWindowSize` adds
 * it to the window height and the stage pads its top by it, which together keep
 * the pill from ever covering the image.
 */
export const ANNOTATION_TOOLBAR_HEIGHT = 48;

/**
 * Breathing room (CSS px) the stage keeps on its left, right and bottom edges so
 * the image never runs into the window edge.
 *
 * Shared deliberately: the stage's CSS padding and the page script's
 * `fitCanvasDisplay` fit math BOTH derive from this, because they have to agree.
 * When they drifted apart the canvas was laid out against the unpadded window and
 * overflowed its container — the image was clipped by this much on each side.
 */
export const ANNOTATION_STAGE_PADDING = 8;

/** The drawing tools the editor offers. `pen`/`line`/`rect` are mandatory. */
export type AnnotationTool = 'pen' | 'line' | 'rect' | 'arrow';

/**
 * A single committed annotation drawn over the base image, in the crop's device
 * pixel space. `pen` (freehand) accumulates many points; `line`/`rect`/`arrow`
 * use the first and last point as their two anchors.
 */
export interface AnnotationStroke {
    tool: AnnotationTool;
    color: string;
    width: number;
    points: Point[];
}

/** Payload of {@link SCREENSHOT_ANNOTATE_INIT_CHANNEL}. */
export interface AnnotateInitPayload {
    /** The cropped screenshot, as a PNG data URL. */
    imageDataUrl: string;
    /** Crop width in device pixels (the canvas's internal resolution). */
    width: number;
    /** Crop height in device pixels (the canvas's internal resolution). */
    height: number;
}

/** On-screen size (CSS px) for the annotation window. */
export interface AnnotationWindowSize {
    width: number;
    height: number;
}

/**
 * The subset of `CanvasRenderingContext2D` the annotation drawing uses. Declaring
 * it structurally (rather than importing the DOM type) keeps this module usable
 * from plain Node/vitest and lets the compositing be tested with a recording stub.
 */
export interface Context2DLike {
    save(): void;
    restore(): void;
    beginPath(): void;
    moveTo(x: number, y: number): void;
    lineTo(x: number, y: number): void;
    stroke(): void;
    clearRect(x: number, y: number, w: number, h: number): void;
    drawImage(image: unknown, dx: number, dy: number, dw: number, dh: number): void;
    lineWidth: number;
    strokeStyle: string;
    lineCap: string;
    lineJoin: string;
}

/** The subset of `HTMLCanvasElement` the export uses (see {@link exportAnnotatedPng}). */
export interface CanvasElementLike {
    width: number;
    height: number;
    getContext(type: '2d'): Context2DLike | null;
    toDataURL(type?: string): string;
}

/** The subset of `document` the export uses — just an off-screen canvas factory. */
export interface DocumentLike {
    createElement(tag: 'canvas'): CanvasElementLike;
}

/**
 * AC-03: draw one annotation stroke onto a 2D context, in the crop's pixel space.
 *
 * Freehand connects every point; line/rect/arrow use the first and last point.
 * The rectangle is stroked as an explicit 4-segment path (no `strokeRect`) so the
 * {@link Context2DLike} surface stays tiny and fully recordable in tests. Kept
 * dependency-free (Math only) so it can be embedded verbatim into the editor page
 * script via `.toString()`, giving the live preview and the flattened export
 * identical rendering.
 */
export function drawAnnotationStroke(ctx: Context2DLike, stroke: AnnotationStroke): void {
    const points = stroke.points;
    if (!points || points.length === 0) {
        return;
    }
    ctx.save();
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = stroke.width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const a = points[0];
    const b = points[points.length - 1];
    if (stroke.tool === 'rect') {
        const x = Math.min(a.x, b.x);
        const y = Math.min(a.y, b.y);
        const w = Math.abs(b.x - a.x);
        const h = Math.abs(b.y - a.y);
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + w, y);
        ctx.lineTo(x + w, y + h);
        ctx.lineTo(x, y + h);
        ctx.lineTo(x, y);
        ctx.stroke();
    } else if (stroke.tool === 'line') {
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
    } else if (stroke.tool === 'arrow') {
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        const angle = Math.atan2(b.y - a.y, b.x - a.x);
        const head = Math.max(8, stroke.width * 3);
        ctx.beginPath();
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(b.x - head * Math.cos(angle - Math.PI / 6), b.y - head * Math.sin(angle - Math.PI / 6));
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(b.x - head * Math.cos(angle + Math.PI / 6), b.y - head * Math.sin(angle + Math.PI / 6));
        ctx.stroke();
    } else {
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        for (let i = 1; i < points.length; i++) {
            ctx.lineTo(points[i].x, points[i].y);
        }
        if (points.length === 1) {
            ctx.lineTo(a.x, a.y);
        }
        ctx.stroke();
    }
    ctx.restore();
}

/**
 * AC-03: paint the whole annotation scene — the base image, then every stroke on
 * top — onto a 2D context. The base image is drawn (never mutated) and the
 * strokes composite above it, so undo/redo can always re-derive the picture from
 * the model. Shared by the editor's live repaint and the flattened export.
 */
export function renderAnnotationScene(
    ctx: Context2DLike,
    baseImage: unknown,
    strokes: AnnotationStroke[],
    size: PixelSize,
): void {
    ctx.clearRect(0, 0, size.width, size.height);
    if (baseImage) {
        ctx.drawImage(baseImage, 0, 0, size.width, size.height);
    }
    for (let i = 0; i < strokes.length; i++) {
        drawAnnotationStroke(ctx, strokes[i]);
    }
}

/**
 * AC-03 (DoD #2): flatten the base image + annotation strokes into a PNG data URL.
 *
 * Creates an off-screen canvas sized to the crop's device dimensions, paints the
 * scene with {@link renderAnnotationScene}, and returns `toDataURL('image/png')`.
 * `doc` is injected so the compositing/export can be tested against a stubbed
 * canvas (jsdom / Node have no real 2D canvas).
 */
export function exportAnnotatedPng(
    doc: DocumentLike,
    baseImage: unknown,
    strokes: AnnotationStroke[],
    size: PixelSize,
): string {
    const canvas = doc.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
        renderAnnotationScene(ctx, baseImage, strokes, size);
    }
    return canvas.toDataURL('image/png');
}

/**
 * AC-03: choose a sensible on-screen size for the annotation window. The canvas's
 * internal resolution stays at the crop's device pixels (full quality); this only
 * sizes the WINDOW so a large / HiDPI crop still fits the work area. Converts the
 * device crop to CSS px (÷ scaleFactor), scales it down to fit `workArea` minus
 * the toolbar, and adds the toolbar height back for the window height.
 */
export function fitAnnotationWindowSize(
    imageDeviceSize: PixelSize,
    scaleFactor: number,
    workArea: PixelSize,
    toolbarHeight: number,
): AnnotationWindowSize {
    const factor = scaleFactor > 0 ? scaleFactor : 1;
    const cssW = imageDeviceSize.width / factor;
    const cssH = imageDeviceSize.height / factor;
    const maxW = Math.max(1, workArea.width);
    const maxH = Math.max(1, workArea.height - toolbarHeight);
    const fit = Math.min(1, maxW / cssW, maxH / cssH);
    return {
        width: Math.max(1, Math.round(cssW * fit)),
        height: Math.max(1, Math.round(cssH * fit)) + toolbarHeight,
    };
}

/**
 * AC-03: build the script that drives the annotation editor page (running in the
 * editor window with the standard preload bridge). Separated from
 * {@link buildAnnotationHtml} so tests can drive it against DOM/window stubs.
 *
 * Flow: receive the cropped image via `cocDesktop.screenshot.onAnnotateInit`,
 * paint it onto the canvas, then let the user pick a tool (pen/line/rect/arrow),
 * colour and stroke width and draw strokes on top. Undo pops the last stroke.
 * "Done" flattens image+strokes and calls `done(pngDataUrl)`; "Cancel"/ESC calls
 * `cancelAnnotate()`. "Save" (AC-03) flattens the same PNG and calls
 * `saveAnnotate(pngDataUrl)` for an on-demand Save-As WITHOUT finishing, so the
 * editor stays open and the user can keep annotating (or save again). Shares the
 * exact drawing/export code with the host via the `.toString()` interpolations
 * below.
 */
export function buildAnnotationPageScript(): string {
    // NOTE: this string runs in the editor page's context, NOT here. Keep it free
    // of TypeScript syntax and of backticks / ${...} (other than the three
    // interpolations below, which embed compiled drawing JS).
    return `(function () {
  var api = window.cocDesktop && window.cocDesktop.screenshot;
  if (!api) { return; }

  var drawAnnotationStroke = ${drawAnnotationStroke.toString()};
  var renderAnnotationScene = ${renderAnnotationScene.toString()};
  var exportAnnotatedPng = ${exportAnnotatedPng.toString()};

  var canvas = document.getElementById('annotate-canvas');
  var ctx = canvas && canvas.getContext ? canvas.getContext('2d') : null;
  var TOP_INSET = ${String(ANNOTATION_TOOLBAR_HEIGHT)};
  var STAGE_PAD = ${String(ANNOTATION_STAGE_PADDING)};

  var baseImage = null;
  var size = { width: 0, height: 0 };
  var strokes = [];
  var current = null;
  var drawing = false;
  var tool = 'pen';
  var color = '#ff3b30';
  var strokeWidth = 4;
  var finished = false;
  var TOOLS = ['pen', 'line', 'rect', 'arrow'];

  function repaint() {
    if (!ctx) { return; }
    var all = current ? strokes.concat([current]) : strokes;
    renderAnnotationScene(ctx, baseImage, all, size);
  }

  function fitCanvasDisplay() {
    if (!canvas || !canvas.style || !size.width || !size.height) { return; }
    // Fit against the stage's CONTENT box, not the raw window: the stage pads
    // its top by TOP_INSET (the pill's reserved inset) and its other three edges
    // by STAGE_PAD. Measuring the unpadded window overflows the container.
    var availW = (window.innerWidth || size.width) - STAGE_PAD * 2;
    var availH = (window.innerHeight || size.height) - TOP_INSET - STAGE_PAD;
    var fit = Math.min(1, availW / size.width, availH / size.height);
    canvas.style.width = Math.max(1, Math.round(size.width * fit)) + 'px';
    canvas.style.height = Math.max(1, Math.round(size.height * fit)) + 'px';
  }

  function setTool(t) {
    tool = t;
    for (var i = 0; i < TOOLS.length; i++) {
      var btn = document.getElementById('annotate-tool-' + TOOLS[i]);
      if (btn) { btn.className = TOOLS[i] === t ? 'tool active' : 'tool'; }
    }
  }

  function toCanvasPoint(e) {
    if (!canvas || !canvas.getBoundingClientRect) { return { x: e.clientX, y: e.clientY }; }
    var rect = canvas.getBoundingClientRect();
    var sx = rect.width ? canvas.width / rect.width : 1;
    var sy = rect.height ? canvas.height / rect.height : 1;
    return { x: (e.clientX - rect.left) * sx, y: (e.clientY - rect.top) * sy };
  }

  function extendCurrent(p) {
    if (current.tool === 'pen') { current.points.push(p); }
    else { current.points = [current.points[0], p]; }
  }

  if (api.onAnnotateInit) {
    api.onAnnotateInit(function (payload) {
      if (!payload) { return; }
      size = { width: payload.width, height: payload.height };
      if (canvas) { canvas.width = payload.width; canvas.height = payload.height; }
      var image = document.createElement('img');
      image.onload = function () { baseImage = image; fitCanvasDisplay(); repaint(); };
      image.src = payload.imageDataUrl;
      fitCanvasDisplay();
      repaint();
    });
  }

  if (canvas && canvas.addEventListener) {
    canvas.addEventListener('mousedown', function (e) {
      if (e.button !== 0) { return; }
      current = { tool: tool, color: color, width: strokeWidth, points: [toCanvasPoint(e)] };
      drawing = true;
    });
    canvas.addEventListener('mousemove', function (e) {
      if (!drawing || !current) { return; }
      extendCurrent(toCanvasPoint(e));
      repaint();
    });
  }

  window.addEventListener('mouseup', function (e) {
    if (!drawing || !current) { return; }
    drawing = false;
    extendCurrent(toCanvasPoint(e));
    strokes.push(current);
    current = null;
    repaint();
  });

  for (var t = 0; t < TOOLS.length; t++) {
    (function (name) {
      var btn = document.getElementById('annotate-tool-' + name);
      if (btn) { btn.addEventListener('click', function () { setTool(name); }); }
    })(TOOLS[t]);
  }

  var colorInput = document.getElementById('annotate-color');
  if (colorInput) {
    colorInput.value = color;
    colorInput.addEventListener('input', function (e) {
      if (e.target && e.target.value) { color = e.target.value; }
    });
  }

  var widthInput = document.getElementById('annotate-width');
  if (widthInput) {
    widthInput.value = String(strokeWidth);
    widthInput.addEventListener('input', function (e) {
      var v = e.target ? Number(e.target.value) : NaN;
      if (v > 0) { strokeWidth = v; }
    });
  }

  function undo() {
    if (strokes.length) { strokes.pop(); repaint(); }
  }

  var undoBtn = document.getElementById('annotate-undo');
  if (undoBtn) { undoBtn.addEventListener('click', undo); }

  function finishDone() {
    if (finished) { return; }
    finished = true;
    api.done(exportAnnotatedPng(document, baseImage, strokes, size));
  }

  function finishCancel() {
    if (finished) { return; }
    finished = true;
    api.cancelAnnotate();
  }

  function saveNow() {
    if (finished || !api.saveAnnotate) { return; }
    api.saveAnnotate(exportAnnotatedPng(document, baseImage, strokes, size));
  }

  var saveBtn = document.getElementById('annotate-save');
  if (saveBtn) { saveBtn.addEventListener('click', saveNow); }

  var doneBtn = document.getElementById('annotate-done');
  if (doneBtn) { doneBtn.addEventListener('click', finishDone); }
  var cancelBtn = document.getElementById('annotate-cancel');
  if (cancelBtn) { cancelBtn.addEventListener('click', finishCancel); }

  window.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { e.preventDefault(); finishCancel(); }
    else if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); undo(); }
  });

  window.addEventListener('resize', fitCanvasDisplay);

  setTool('pen');
})();`;
}

/**
 * AC-02: the toolbar icons. Inline SVG (no icon font, no sprite, no network
 * fetch) so the `data:` URL page stays self-contained. Every icon inherits the
 * button's colour via `currentColor`, so the active-tool and hover states style
 * the glyph for free.
 */
const svgIcon = (body: string): string =>
    `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" ` +
    `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;

const ICON_PEN = svgIcon('<path d="M11.4 2.2 13.8 4.6 5.4 13H3v-2.4z"/><path d="M9.9 3.7 12.3 6.1"/>');
const ICON_LINE = svgIcon('<path d="M3 13 13 3"/>');
const ICON_RECT = svgIcon('<rect x="2.5" y="4" width="11" height="8" rx="1.5"/>');
const ICON_ARROW = svgIcon('<path d="M3 13 13 3"/><path d="M8.4 3H13v4.6"/>');
const ICON_UNDO = svgIcon('<path d="M4 8h5.5a3 3 0 0 1 0 6H6"/><path d="M6.5 5.5 4 8l2.5 2.5"/>');
const ICON_COLOR = svgIcon('<path d="M8 2.3 4.7 6.6a4.2 4.2 0 1 0 6.6 0z"/>');
const ICON_SAVE = svgIcon('<path d="M8 2.5v7"/><path d="M5 7l3 2.5L11 7"/><path d="M3 11.5v1a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1"/>');
const ICON_WIDTH = svgIcon(
    '<path d="M3 4.5h10" stroke-width="1"/><path d="M3 8h10" stroke-width="2"/><path d="M3 12h10" stroke-width="3"/>',
);

/**
 * AC-03/AC-01: the full HTML document for the annotation editor window, loaded as
 * a data: URL (self-contained inline styles — independent of the SPA, and it
 * fetches nothing over the network).
 *
 * The window is frameless (see `openAnnotationEditor`), so the chrome is one
 * rounded, translucent toolbar PILL floating over a full-height stage rather than
 * a full-width bar with a bottom border. The pill itself is the window's drag
 * region (`-webkit-app-region: drag`) and every control inside it opts back out
 * with `no-drag`, so dragging the pill's empty padding moves the window while
 * clicking a tool does not. The stage pads its top by
 * {@link ANNOTATION_TOOLBAR_HEIGHT} so the pill never covers the image.
 *
 * Colours are sampled from the SPA's dark theme (`tailwind.css`): `#1e1e1e`
 * canvas backdrop, `#252526` surface, `#3c3c3c` borders, `#cccccc` text and the
 * `#5b4bdb` VS Code accent. The tools, Undo and Save are inline-SVG icon buttons
 * whose text labels survive as `title`/`aria-label` tooltips; Cancel and Done keep
 * readable text. Save (AC-03) is an on-demand Save-As that leaves the editor open —
 * Done no longer forces a file dialog. Embeds {@link buildAnnotationPageScript}.
 * Deliberately contains NO Excalidraw.
 */
export function buildAnnotationHtml(): string {
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden;
    background: #1e1e1e; color: #cccccc;
    font: 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    user-select: none; -webkit-user-select: none;
  }
  /* The floating pill: the whole window's title-bar drag handle. */
  #annotate-toolbar {
    position: fixed; z-index: 10; top: 8px; left: 50%; transform: translateX(-50%);
    display: flex; align-items: center; gap: 4px; box-sizing: border-box;
    max-width: calc(100vw - 16px); padding: 5px 8px; border-radius: 12px;
    background: rgba(37, 38, 38, 0.86); border: 1px solid rgba(255, 255, 255, 0.09);
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.55);
    -webkit-backdrop-filter: blur(14px) saturate(160%);
    backdrop-filter: blur(14px) saturate(160%);
    -webkit-app-region: drag;
  }
  #annotate-toolbar button,
  #annotate-toolbar input,
  #annotate-toolbar label { -webkit-app-region: no-drag; }
  #annotate-toolbar .tool, #annotate-toolbar button {
    height: 28px; padding: 0 10px; border-radius: 7px; cursor: pointer;
    color: #cccccc; background: transparent; border: 1px solid transparent;
    font: inherit; line-height: 1;
  }
  /* Icon-only buttons: square, with the inline SVG centred. */
  #annotate-toolbar .tool, #annotate-toolbar #annotate-undo, #annotate-toolbar #annotate-save {
    width: 28px; padding: 0;
    display: inline-flex; align-items: center; justify-content: center;
  }
  #annotate-toolbar svg { width: 16px; height: 16px; display: block; }
  #annotate-toolbar .tool:hover, #annotate-toolbar button:hover {
    background: rgba(255, 255, 255, 0.09);
  }
  #annotate-toolbar .tool:active, #annotate-toolbar button:active {
    background: rgba(255, 255, 255, 0.15);
  }
  #annotate-toolbar button:focus-visible, #annotate-toolbar input:focus-visible {
    outline: 2px solid #5b4bdb; outline-offset: 2px;
  }
  #annotate-toolbar .tool.active {
    background: #5b4bdb; border-color: #5b4bdb; color: #ffffff;
  }
  #annotate-toolbar .tool.active:hover { background: #4a3bcc; }
  #annotate-toolbar .divider {
    width: 1px; height: 18px; margin: 0 3px; background: rgba(255, 255, 255, 0.12);
  }
  /* Affordance icons sitting in front of the colour / width inputs. */
  #annotate-toolbar .hint {
    display: inline-flex; align-items: center; color: #8c8c8c; margin: 0 2px;
  }
  #annotate-toolbar input[type="color"] {
    width: 28px; height: 28px; padding: 2px; border: 1px solid #3c3c3c;
    border-radius: 7px; background: #252526; cursor: pointer;
  }
  #annotate-toolbar input[type="color"]::-webkit-color-swatch-wrapper { padding: 0; }
  #annotate-toolbar input[type="color"]::-webkit-color-swatch {
    border: none; border-radius: 5px;
  }
  #annotate-toolbar input[type="range"] { width: 84px; accent-color: #5b4bdb; cursor: pointer; }
  #annotate-cancel { border-color: #3c3c3c !important; }
  #annotate-done {
    background: #5b4bdb !important; border-color: #5b4bdb !important; color: #ffffff !important;
  }
  #annotate-done:hover { background: #4a3bcc !important; }
  /* Full-height stage; the top pad is the pill's reserved inset. */
  #annotate-stage {
    position: absolute; inset: 0; box-sizing: border-box;
    padding: ${String(ANNOTATION_TOOLBAR_HEIGHT)}px ${String(ANNOTATION_STAGE_PADDING)}px ${String(ANNOTATION_STAGE_PADDING)}px;
    display: flex; align-items: center; justify-content: center; overflow: auto;
    background: #1e1e1e;
  }
  #annotate-canvas {
    background: #ffffff; cursor: crosshair;
    box-shadow: 0 0 0 1px #3c3c3c, 0 10px 30px rgba(0, 0, 0, 0.5);
  }
</style>
</head>
<body>
  <div id="annotate-toolbar">
    <button id="annotate-tool-pen" class="tool active" title="${tr('screenshot.pen')}" aria-label="${tr('screenshot.pen')}">${ICON_PEN}</button>
    <button id="annotate-tool-line" class="tool" title="${tr('screenshot.line')}" aria-label="${tr('screenshot.line')}">${ICON_LINE}</button>
    <button id="annotate-tool-rect" class="tool" title="${tr('screenshot.rect')}" aria-label="${tr('screenshot.rect')}">${ICON_RECT}</button>
    <button id="annotate-tool-arrow" class="tool" title="${tr('screenshot.arrow')}" aria-label="${tr('screenshot.arrow')}">${ICON_ARROW}</button>
    <span class="divider"></span>
    <span class="hint" aria-hidden="true">${ICON_COLOR}</span>
    <input id="annotate-color" type="color" value="#ff3b30" title="${tr('screenshot.color')}" aria-label="${tr('screenshot.color')}">
    <span class="hint" aria-hidden="true">${ICON_WIDTH}</span>
    <input id="annotate-width" type="range" min="1" max="24" value="4" title="${tr('screenshot.strokeWidth')}" aria-label="${tr('screenshot.strokeWidth')}">
    <button id="annotate-undo" title="${tr('screenshot.undoKey')}" aria-label="${tr('screenshot.undo')}">${ICON_UNDO}</button>
    <span class="divider"></span>
    <button id="annotate-save" title="${tr('screenshot.savePngMore')}" aria-label="${tr('screenshot.savePng')}">${ICON_SAVE}</button>
    <button id="annotate-cancel" title="${tr('screenshot.cancelKey')}">${tr('app.cancel')}</button>
    <button id="annotate-done">${tr('screenshot.done')}</button>
  </div>
  <div id="annotate-stage">
    <canvas id="annotate-canvas" width="1" height="1"></canvas>
  </div>
  <script>${buildAnnotationPageScript()}</script>
</body>
</html>`;
}

// ─── AC-04: finish → two sinks (clipboard + chat-attach) ────────────────────
//
// "Done" flattens the annotation to a PNG data URL (see `exportAnnotatedPng`),
// then fans it out to two required sinks IN ORDER: (a) the OS clipboard and
// (b) the active chat draft in the main CoC window. Saving to a file is NO
// LONGER part of finishing (AC-03): it is its own toolbar button routed through
// `SCREENSHOT_ANNOTATE_SAVE_CHANNEL`, so Done never forces a Save-As dialog. The
// Electron wiring (`clipboard.write`, `webContents.send`,
// `dialog.showSaveDialog` + `fs`) lives in `screenshot-capture-host.ts`;
// everything testable is here: the push-channel constant, the ordered dispatcher
// (with injected sinks), and the default save filename.

/**
 * IPC channel: main → the main SPA window, pushing a finished screenshot PNG data
 * URL to attach to the active chat draft (AC-04 sink b). One-way push, mirroring
 * the `find-result` relay: the SPA subscribes via the preload bridge and adds a
 * `ChatAttachment` to its composer draft (respecting the attachment limits).
 */
export const SCREENSHOT_ATTACH_CHANNEL = 'coc-desktop:screenshot-attach';

/**
 * The two sinks a finished annotation fans out to, injected so the ordered
 * dispatch is unit-testable without `electron`. Saving to a file is NOT one of
 * them (AC-03) — it is the toolbar's own explicit action.
 */
export interface AnnotationSinks {
    /** (a) Copy the flattened PNG to the OS clipboard. */
    writeClipboard: (pngDataUrl: string) => Promise<void>;
    /** (b) Push the PNG to the active chat draft in the main window. */
    attachToChat: (pngDataUrl: string) => void;
}

/** Which sinks succeeded — a failed sink is recorded, never thrown. */
export interface AnnotationDispatchResult {
    clipboard: boolean;
    attached: boolean;
}

/** The sink labels, in dispatch order (for the {@link dispatchAnnotationSinks} error hook). */
export type AnnotationSinkName = 'clipboard' | 'attach';

/**
 * AC-04 (DoD #2): fan a finished annotation PNG out to the two sinks IN ORDER —
 * clipboard, then chat-attach. No Save-As runs here: per AC-03 "Done" never
 * opens a file dialog.
 *
 * Each sink is isolated: a failure is caught and reported through `onError`,
 * NEVER rethrown and never undoing an earlier sink. Returns which sinks
 * succeeded.
 */
export async function dispatchAnnotationSinks(
    pngDataUrl: string,
    sinks: AnnotationSinks,
    onError?: (sink: AnnotationSinkName, err: unknown) => void,
): Promise<AnnotationDispatchResult> {
    const result: AnnotationDispatchResult = { clipboard: false, attached: false };
    try {
        await sinks.writeClipboard(pngDataUrl);
        result.clipboard = true;
    } catch (err) {
        onError?.('clipboard', err);
    }
    try {
        sinks.attachToChat(pngDataUrl);
        result.attached = true;
    } catch (err) {
        onError?.('attach', err);
    }
    return result;
}

/**
 * AC-04: build the default Save-As filename for a screenshot — a timestamped
 * `screenshot-YYYY-MM-DD-HH-MM-SS.png` from the given moment's LOCAL components.
 * Pure (takes the `Date` in) so it is deterministic under test.
 */
export function buildScreenshotFileName(date: Date): string {
    const pad = (n: number): string => String(n).padStart(2, '0');
    const stamp =
        date.getFullYear() +
        '-' + pad(date.getMonth() + 1) +
        '-' + pad(date.getDate()) +
        '-' + pad(date.getHours()) +
        '-' + pad(date.getMinutes()) +
        '-' + pad(date.getSeconds());
    return `screenshot-${stamp}.png`;
}
