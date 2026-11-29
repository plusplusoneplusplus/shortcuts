import { NativeBrowserProcess } from '@plusplusoneplusplus/coc-native/browser';
import { BrowserHostError } from './browser-host-contract';
import type { BrowserFailureReason } from './browser-view-policy';

/**
 * Stdio JSON-line transport to the macOS `coc-wkwebview` helper. The helper speaks the
 * shared native framing (ready handshake, id-first replies, 1 MiB frames).
 */
export class WkWebViewProcess extends NativeBrowserProcess<BrowserHostError> {
    constructor(binary: () => string, profile: string,
        onEvent: (message: Record<string, unknown>) => void,
        onFailure: (error: BrowserHostError) => void) {
        super(binary, profile, onEvent, onFailure, {
            createError: (reason, message) => new BrowserHostError(reason as BrowserFailureReason, message),
            name: 'WKWebView', viewOps: ['evaluate', 'input', 'screenshot', 'focus-emulation', 'navigation-decision', 'site-info', 'capture-annotation', 'control-activity', 'pixel-ratio'], captureOps: ['screenshot', 'capture-annotation'],
            // A page exception or lost result; the control maps it, the process stays healthy.
            reasons: ['evaluation-failed'],
        });
    }
}
