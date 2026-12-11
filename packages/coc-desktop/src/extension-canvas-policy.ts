import { validateBrowserUrl } from './browser-view-policy';

function httpUrl(value: unknown): URL | undefined {
    const checked = validateBrowserUrl(value);
    if (!checked.ok) return undefined;
    const url = new URL(checked.url);
    return url.username || url.password ? undefined : url;
}

/** Loopback names the Copilot app accepts too: `localhost`, `127.0.0.0/8` and `[::1]`. */
function isLoopbackHost(hostname: string): boolean {
    return hostname === 'localhost' || hostname === '[::1]'
        || /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(hostname);
}

/** Canvas runtimes serve HTTP on loopback, never on a remote host. */
export function extensionCanvasUrl(value: unknown): string | undefined {
    const url = httpUrl(value);
    return url?.protocol === 'http:' && isLoopbackHost(url.hostname) ? url.href : undefined;
}

export function classifyExtensionCanvasNavigation(
    target: unknown, instanceUrl: string,
): 'allow' | 'external' | 'deny' {
    const initial = extensionCanvasUrl(instanceUrl);
    const url = httpUrl(target);
    if (!initial || !url) return 'deny';
    return url.origin === new URL(initial).origin ? 'allow' : 'external';
}

/**
 * Page permissions a canvas page gets, as in the Copilot app: writing to the clipboard,
 * fullscreen and pointer lock (games, drawing tools). Camera, microphone, location,
 * notifications, clipboard reads and everything else stay denied.
 */
const GRANTED_PAGE_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen', 'pointerLock']);

export function isExtensionCanvasPermissionGranted(permission: unknown): boolean {
    return typeof permission === 'string' && GRANTED_PAGE_PERMISSIONS.has(permission);
}
