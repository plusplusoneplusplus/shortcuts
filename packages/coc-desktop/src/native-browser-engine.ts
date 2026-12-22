import { screen, type BrowserWindow } from 'electron';
import { BrowserHostError } from './browser-host-contract';
import type { BrowserAvailability } from './browser-view-policy';

type Unavailable = Pick<BrowserAvailability, 'reason' | 'message'>;

/** Everything `NativeBrowserHost` needs to know about the system it runs on. */
export interface NativeBrowserEngine {
    readonly engine: 'webview2' | 'wkwebview';
    readonly name: string;
    supported(): boolean;
    readonly unsupported: string;
    /** What the helper's `--check` may report besides being available. */
    readonly unavailable: Readonly<Record<string, Unavailable | undefined>>;
    binary(): string;
    /** The owner window as the helper's `parent`. */
    parent(window: BrowserWindow): string;
    /** Where the owner window's content starts on screen, in the system's own units. */
    contentOrigin(window: BrowserWindow): { x: number; y: number };
    /** Pages are windows of the helper's own, so giving the keyboard back means activating the owner window. */
    readonly ownWindows: boolean;
    /** The engine refuses invalid certificates and offers no way to proceed. */
    readonly rejectsInvalidCertificates: boolean;
    /** The helper reports each new document and its icon; otherwise they are read from the page's state. */
    readonly reportsDocuments: boolean;
    /** The engine drops clicks on a new page until it draws, for up to half a second (Chromium's paint holding). */
    readonly dropsEarlyClicks: boolean;
}

/** Only desktop hosts of the right system load the helper. */
const native = () => require('@plusplusoneplusplus/coc-native') as typeof import('@plusplusoneplusplus/coc-native');

export const WEBVIEW2: NativeBrowserEngine = {
    engine: 'webview2',
    name: 'WebView2',
    supported: () => process.platform === 'win32' && process.arch === 'x64',
    unsupported: 'WebView2 is available only on Windows x64. Use Electron on this platform.',
    unavailable: {
        'missing-runtime': { reason: 'missing-runtime', message: 'Install the Microsoft Edge WebView2 Runtime, then retry. CoC does not install it automatically.' },
    },
    binary: () => native().loadWebView2Binary(),
    parent: window => {
        const handle = window.getNativeWindowHandle();
        return handle.length === 8 ? handle.readBigUInt64LE().toString() : String(handle.readUInt32LE());
    },
    contentOrigin: window => {
        const { x, y } = window.getContentBounds();
        return screen.dipToScreenPoint({ x, y });
    },
    ownWindows: false,
    rejectsInvalidCertificates: false,
    reportsDocuments: true,
    dropsEarlyClicks: true,
};

export const WKWEBVIEW: NativeBrowserEngine = {
    engine: 'wkwebview',
    name: 'WebKit (WKWebView)',
    supported: () => process.platform === 'darwin',
    unsupported: 'WebKit (WKWebView) is available only on macOS. Use Electron on this platform.',
    unavailable: {
        'unsupported-platform': { reason: 'unsupported-platform', message: 'WebKit (WKWebView) requires macOS 14 or later. Use Electron.' },
    },
    binary: () => native().loadWkWebViewBinary(),
    // macOS media source ids are `window:<CGWindowID>:0`, and a CGWindowID is the NSWindow's windowNumber.
    parent: window => {
        const id = /^window:([1-9]\d*):/.exec(window.getMediaSourceId())?.[1];
        if (!id) throw new BrowserHostError('no-window', 'Browser window has no native window.');
        return id;
    },
    contentOrigin: window => {
        const { x, y } = window.getContentBounds();
        return { x, y };
    },
    ownWindows: true,
    rejectsInvalidCertificates: true,
    reportsDocuments: false,
    dropsEarlyClicks: false,
};
