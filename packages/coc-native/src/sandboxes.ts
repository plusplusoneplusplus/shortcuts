/**
 * Sandboxes and project threads, run natively (`rust/core/src/sandboxes/`):
 * the pull requests, plugins, uploads and run reports around a sandbox. Was
 * part of coc's `server/sandboxes`, whose modules name the operations. An
 * operation reaches the server through the `host` operations its Rust module
 * lists.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { answerRequests, callWithHost, callWithHostSync, NativeCallError, type NativeHost } from './native-host';

export { answerRequests, NativeCallError, type NativeHost };

/** The slice of the addon this capability needs. */
export interface NativeSandboxesAddon {
    runSandboxOp: typeof Bindings.runSandboxOp;
    runSandboxOpSync: typeof Bindings.runSandboxOpSync;
    NativeThreadRunReporter: typeof Bindings.NativeThreadRunReporter;
    NativeSandboxEngine: typeof Bindings.NativeSandboxEngine;
}

let cached: NativeSandboxesAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeSandboxes(): NativeSandboxesAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Partial<NativeSandboxesAddon> | null;
    if (typeof addon?.runSandboxOp === 'function' && typeof addon.runSandboxOpSync === 'function'
        && typeof addon.NativeThreadRunReporter === 'function' && typeof addon.NativeSandboxEngine === 'function') {
        return (cached = addon as NativeSandboxesAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the sandboxes capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Run one operation; `context` holds what the server binds, such as `now`. */
export function runSandboxOp<T>(op: string, args: object, host: NativeHost = {}, context: object = {}): Promise<T> {
    return callWithHost<T>(host, (toJson, callHost) =>
        loadNativeSandboxes().runSandboxOp(op, toJson(args), toJson(context), callHost));
}

/** {@link runSandboxOp} to the end on this thread; its host operations must be synchronous. */
export function runSandboxOpSync<T>(op: string, args: object, context: object = {}, host: NativeHost = {}): T {
    return callWithHostSync<T>(host, (toJson, callHost) =>
        loadNativeSandboxes().runSandboxOpSync(op, toJson(args), toJson(context), callHost));
}

/** Holds the finished runs of project threads and posts them to the chats that started them. */
export class ThreadRunReports {
    private readonly native = new (loadNativeSandboxes().NativeThreadRunReporter)();

    constructor(private readonly host: NativeHost) {}

    /** Hand over one finished run. */
    report<T>(report: object, context: object): Promise<T> {
        return callWithHost<T>(this.host, (toJson, callHost) => this.native.report(toJson(report), toJson(context), callHost));
    }

    /** Post the held results that are ready. */
    endPass(context: object): Promise<void> {
        return callWithHost<void>(this.host, (toJson, callHost) => this.native.endPass(toJson(context), callHost));
    }
}

/** One answer of the sandbox engine; `status` is the HTTP status of a refusal. */
export interface SandboxEngineAnswer {
    ok?: unknown;
    error?: { message: string; status?: number };
}

/**
 * The Rust sandbox manager run in this process (`rust/core/src/sandboxes/engine.rs`,
 * which lists the `host` operations and the calls it answers). `coc-server`
 * runs the same one when it owns the sandboxes.
 */
export function openSandboxEngine(dataDir: string, host: NativeHost): (op: string, args: object) => Promise<SandboxEngineAnswer> {
    const native = new (loadNativeSandboxes().NativeSandboxEngine)(dataDir, answerRequests(host));
    return async (op, args) => JSON.parse(await native.call(op, JSON.stringify(args))) as SandboxEngineAnswer;
}
