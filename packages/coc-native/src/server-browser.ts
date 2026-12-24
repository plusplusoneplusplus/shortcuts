/**
 * The server's own headless Chromium, natively (`rust/core/src/server_browser`):
 * which browser to start, what to say when it stops, which pages a window may
 * show, which cookies a shared sign-in brings, and what one viewer input is to
 * a page. coc keeps the process, its pipes and the tabs.
 */

import * as os from 'node:os';

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeServerBrowserAddon {
    serverBrowserRun: typeof Bindings.serverBrowserRun;
}

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeServerBrowser(): NativeServerBrowserAddon {
    const addon = loadNativeAddon() as unknown as NativeServerBrowserAddon | null;
    if (typeof addon?.serverBrowserRun === 'function') return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the server browser capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

function run<T>(op: { op: string } & Record<string, unknown>): T {
    return JSON.parse(loadNativeServerBrowser().serverBrowserRun(JSON.stringify(op))) as T;
}

/** The variables that say where a browser is. */
const BROWSER_VARIABLES = ['COC_BROWSER_PATH', 'PATH', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA', 'PLAYWRIGHT_BROWSERS_PATH'];

/** The Chrome or Chromium installed on this machine; throws a message saying how to get one. */
export function findChromium(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
    // Read by name, since Windows finds a variable in any case.
    return run({ op: 'findChromium', platform, env: Object.fromEntries(BROWSER_VARIABLES.map(name => [name, env[name]])), home });
}

export interface ChromiumExit {
    executable: string;
    /** It said that the system blocks its sandbox. */
    sandboxBlocked: boolean;
    /** The end of what it printed. */
    stderr: string;
    code: number | null;
    signal: NodeJS.Signals | null;
}

/** Why Chromium stopped, and what to do about it. */
export function chromiumExitMessage(exit: ChromiumExit): string {
    return run({ op: 'exitMessage', ...exit });
}

/** The CDP call that plays one viewer input into a page of this size. */
export function browserInputCall(input: object, size: { width: number; height: number }, platform: NodeJS.Platform = process.platform): [method: string, params: Record<string, unknown>] {
    return run({ op: 'inputCall', input, size, platform });
}

/** Whether a window may show `url`: this machine's pages, plus over https the sites whose sign-in was shared with it. */
export function isServerBrowserPageAllowed(url: string, sites: readonly string[] = []): boolean {
    return run({ op: 'pageAllowed', url, sites });
}

/** Why a window does not open `url`. */
export function serverBrowserPageRefusal(url: string, sites: readonly string[] = []): string {
    return run({ op: 'pageRefusal', url, sites });
}

/**
 * The site of a shared sign-in with its own cookies, as `Storage.setCookies` takes them; cookies of other
 * sites are left out. Throws when the page is not https or has no cookies here. No error quotes a cookie.
 */
export function sharedSignIn(url: string, cookies: readonly object[]): { site: string; cookies: Array<Record<string, unknown>> } {
    return run({ op: 'signIn', url, cookies });
}
