import { createCdpBrowserControl, type BrowserCdpTransport, type BrowserControl } from '@plusplusoneplusplus/coc/browser-control';
import type { BrowserHostedView } from './browser-host-contract';

/** Attaches the CDP-backed `control` to a Chromium engine view. */
export function withCdpControl<T extends BrowserCdpTransport & Partial<BrowserHostedView>>(view: T): T & { readonly control: BrowserControl } {
    return Object.assign(view, { control: createCdpBrowserControl(view) });
}
