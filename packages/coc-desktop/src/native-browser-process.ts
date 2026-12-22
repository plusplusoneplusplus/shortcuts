import { NativeBrowserProcess, type NativeBrowserProcessOptions as ProcessOptions } from '@plusplusoneplusplus/coc-native/browser';
import { BrowserHostError } from './browser-host-contract';
import type { BrowserFailureReason } from './browser-view-policy';

export type NativeHelperOptions = Partial<Omit<ProcessOptions<BrowserHostError>, 'createError'>>;

/** Transport to the `skiff` helper, which takes the same commands on Windows and macOS. */
export class NativeHelperProcess extends NativeBrowserProcess<BrowserHostError> {
    constructor(name: string, binary: () => string, profile: string,
        onEvent: (message: Record<string, unknown>) => void,
        onFailure: (error: BrowserHostError) => void,
        options: NativeHelperOptions = {}) {
        super(binary, profile, onEvent, onFailure, {
            name,
            viewOps: ['evaluate', 'frames', 'input', 'screenshot', 'focus-emulation', 'navigation-decision', 'site-info', 'capture-annotation', 'control-activity', 'pixel-ratio'],
            captureOps: ['screenshot', 'capture-annotation'],
            // A page exception, a lost result or a page that cannot be drawn; the process stays healthy.
            reasons: ['evaluation-failed', 'capture-failed'],
            ...options,
            createError: (reason, message) => new BrowserHostError(reason as BrowserFailureReason, message),
        });
    }
}
