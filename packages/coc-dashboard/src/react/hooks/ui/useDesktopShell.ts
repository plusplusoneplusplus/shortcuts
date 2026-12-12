/**
 * Detect whether the SPA is running inside the Electron desktop shell.
 *
 * The desktop preload exposes a `window.cocDesktop = { isDesktop: true, ... }`
 * bridge (see packages/coc-desktop/src/preload.ts). This is the single source
 * of truth for "am I in the Electron app" — do NOT confuse it with
 * `useBreakpoint().isDesktop`, which only means "wide viewport."
 *
 * A plain function (not a hook) is enough: the bridge value is fixed for the
 * window's lifetime, so no reactivity is needed.
 */
export function isDesktopShell(): boolean {
    return (
        typeof window !== 'undefined' &&
        (window as { cocDesktop?: { isDesktop?: boolean } }).cocDesktop?.isDesktop === true
    );
}

/**
 * True inside the Electron desktop shell on macOS. There the window uses
 * `hiddenInset`: no native title bar, and the traffic lights overlay the
 * top-left of the page, so the SPA must provide its own drag strip (which also
 * gives double-click-to-zoom) and keep its controls clear of the lights.
 * Falls back to navigator.platform for builds whose preload doesn't expose
 * cocDesktop.platform yet.
 */
export function isMacDesktopShell(): boolean {
    return (
        isDesktopShell() &&
        (
            (window as { cocDesktop?: { platform?: string } }).cocDesktop?.platform === 'darwin' ||
            /Mac/.test(navigator.platform)
        )
    );
}
