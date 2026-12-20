/**
 * Direct Copilot HTTP inference, run natively (`rust/core/src/copilot_http`).
 * coc-agent-sdk's `CopilotHttpClient` drives it.
 *
 * Rust owns the endpoint policy, model bindings, request bodies, the shared
 * model catalog, the HTTP request (CLI header profile, no redirects, bounded
 * body, status categories) and the strict response parser. The caller keeps
 * what needs JavaScript: reading the credential, an embedder's endpoint
 * policy, its `AbortSignal`, and logging.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

/** The slice of the addon this capability needs. */
export interface NativeCopilotHttpAddon {
    NativeCopilotHttp: typeof Bindings.NativeCopilotHttp;
    ProviderCancel: typeof Bindings.ProviderCancel;
    copilotHttpDefaultBindings: typeof Bindings.copilotHttpDefaultBindings;
}

function isCopilotHttpAddon(addon: unknown): addon is NativeCopilotHttpAddon {
    const candidate = addon as Partial<NativeCopilotHttpAddon> | null;
    return typeof candidate?.NativeCopilotHttp === 'function'
        && typeof candidate.NativeCopilotHttp.prototype?.prepare === 'function'
        && typeof candidate.ProviderCancel === 'function'
        && typeof candidate.copilotHttpDefaultBindings === 'function';
}

/** Required direct Copilot HTTP capability; a missing or stale addon is a hard error. */
export function loadNativeCopilotHttp(): NativeCopilotHttpAddon {
    const addon = loadNativeAddon();
    if (isCopilotHttpAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Copilot HTTP capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeCopilotHttpStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isCopilotHttpAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: `${status.binaryPath} does not export the Copilot HTTP capability` };
}

/** A failure: a fixed `DIRECT_*` code and message, never upstream text. */
export interface CopilotHttpFailure {
    code: string;
    message: string;
    inferenceDispatched: boolean;
    requestId?: string;
}

export type CopilotHttpOutcome<T> = { ok: true; value: T } | { ok: false; error: CopilotHttpFailure };

export interface CopilotHttpNativeBinding {
    api: 'responses' | 'chat-completions';
    reportedModels: string[];
    outputLimitField: 'max_tokens' | 'max_completion_tokens' | 'max_output_tokens';
    jsonSchema: boolean;
    reasoningEfforts?: string[];
}

export interface CopilotHttpNativeCompletion {
    text: string;
    reportedModel: string;
    cacheHit: boolean;
    catalogEndpointMetadata: 'advertised' | 'unknown';
    catalogMs: number;
    inferenceMs: number;
    requestId?: string;
    tokenUsage?: {
        inputTokens: number; outputTokens: number; totalTokens: number;
        cacheReadTokens: number; cacheWriteTokens: number; turnCount: number;
    };
    usageUnavailableReason?: string;
    tokenCounts?: {
        inputTokens: number; outputTokens: number; totalTokens: number; turnCount: number;
        cacheReadTokens?: number; cacheWriteTokens?: number;
    };
    totalNanoAiu?: number;
}

export interface CopilotHttpCredential {
    token: string;
    host: string;
    login: string;
    /** The configured credential source; part of the private cache identity. */
    source: string;
}

/** A completion whose local checks passed; `dispatched` turns true once inference is sent. */
export interface CopilotHttpPrepared {
    readonly dispatched: boolean;
}

/** The built-in model bindings. */
export function copilotHttpDefaultBindings(addon: NativeCopilotHttpAddon = loadNativeCopilotHttp()): Record<string, CopilotHttpNativeBinding> {
    return JSON.parse(addon.copilotHttpDefaultBindings());
}

export interface NativeCopilotHttpOptions {
    /** Defaults to `https://api.githubcopilot.com`. */
    endpoint?: string;
    /** The embedder's own policy approved `endpoint` (also lifts the github.com credential-host rule). */
    trusted?: boolean;
    /** Replaces the built-in bindings. */
    bindings?: Record<string, unknown>;
}

/** One native client and its catalog cache. */
export class NativeCopilotHttpClient {
    private readonly native: Bindings.NativeCopilotHttp;

    constructor(options: NativeCopilotHttpOptions = {}, private readonly addon: NativeCopilotHttpAddon = loadNativeCopilotHttp()) {
        this.native = new addon.NativeCopilotHttp(options.endpoint ?? null, options.trusted ?? false,
            options.bindings === undefined ? null : JSON.stringify(options.bindings));
    }

    checkEndpoint(): CopilotHttpOutcome<string> {
        return JSON.parse(this.native.checkEndpoint());
    }

    checkBinding(model: unknown): CopilotHttpOutcome<CopilotHttpNativeBinding> {
        return JSON.parse(this.native.checkBinding(JSON.stringify(model ?? null)));
    }

    checkCredentialHost(host: string): CopilotHttpOutcome<null> {
        return JSON.parse(this.native.checkCredentialHost(host));
    }

    /**
     * Every check that needs no credential or network. `input` is the
     * completion input without its `signal`; `keys` are the caller's own keys
     * (JSON drops `undefined` values).
     */
    prepare(input: object, keys: string[]): CopilotHttpOutcome<CopilotHttpPrepared> {
        const prepared = this.native.prepare(JSON.stringify(input), keys);
        const error = prepared.errorJson;
        return error ? JSON.parse(error) : { ok: true, value: prepared };
    }

    /**
     * Send a prepared completion. Resolves `null` once `signal` aborts (the
     * caller knows why); the request stops on the native side too.
     */
    async complete(prepared: CopilotHttpPrepared, credential: CopilotHttpCredential, signal?: AbortSignal): Promise<CopilotHttpOutcome<CopilotHttpNativeCompletion | null>> {
        const cancel = new this.addon.ProviderCancel();
        const onAbort = () => cancel.cancel();
        if (signal?.aborted) cancel.cancel();
        else signal?.addEventListener('abort', onAbort, { once: true });
        try {
            return JSON.parse(await this.native.complete(prepared as Bindings.CopilotHttpPrepared, JSON.stringify(credential), cancel));
        } finally {
            signal?.removeEventListener('abort', onAbort);
        }
    }

    /** Stop catalog fetches and forget every cached catalog. */
    cleanup(): void {
        this.native.cleanup();
    }
}
