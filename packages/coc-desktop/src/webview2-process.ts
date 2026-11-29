import { NativeBrowserProcess, type NativeBrowserProcessOptions as ProcessOptions } from '@plusplusoneplusplus/coc-native/browser';
import { BrowserHostError } from './browser-host-contract';
import type { BrowserFailureReason } from './browser-view-policy';

export { browserMessage } from '@plusplusoneplusplus/coc-native/browser';
export type NativeBrowserProcessOptions = Omit<ProcessOptions<BrowserHostError>, 'createError'>;

/** Windows engine policy over the shared native browser transport. */
export class WebView2Process extends NativeBrowserProcess<BrowserHostError> {
    constructor(binary: () => string, profile: string,
        onEvent: (message: Record<string, unknown>) => void,
        onFailure: (error: BrowserHostError) => void,
        options: NativeBrowserProcessOptions = {}) {
        super(binary, profile, onEvent, onFailure, {
            name: 'WebView2',
            viewOps: ['cdp', 'cdp-subscribe', 'capture-annotation'],
            captureOps: ['capture-annotation'],
            ...options,
            createError: (reason, message) => new BrowserHostError(reason as BrowserFailureReason, message),
        });
    }
}
