import { NativeCopilotHttpClient, type CopilotHttpFailure, type CopilotHttpOutcome, type CopilotHttpPrepared } from '@plusplusoneplusplus/coc-native';
import { getAIServiceLogger } from '../logger';
import { DEFAULT_AI_TIMEOUT_MS } from '@plusplusoneplusplus/forge';
import { CopilotDirectError, directError, type CopilotDirectErrorCode } from './errors';
import { readCopilotCredential, validateCredentialConfig } from './credentials';
import { withAbort } from './transport';
import type { CopilotCompletionInput, CopilotCompletionResult, CopilotHttpConfig, CopilotModelBinding } from './types';

function failure(error: CopilotHttpFailure): CopilotDirectError {
    return new CopilotDirectError(error.code as CopilotDirectErrorCode, error.message, error.inferenceDispatched, error.requestId);
}
function unwrap<T>(outcome: CopilotHttpOutcome<T>): T {
    if (!outcome.ok) throw failure(outcome.error);
    return outcome.value;
}

/**
 * Buffered HTTP inference; default credentials read the active account from CLI config.
 * The endpoint policy, bindings, bodies, catalog cache, request and parser are native
 * (coc-native `copilot_http`); this side reads the credential, applies an embedder's
 * endpoint policy, owns cancellation and deadlines, and logs.
 */
export class CopilotHttpClient {
    private readonly config: CopilotHttpConfig;
    private readonly active = new Set<AbortController>();
    private nativeClient?: NativeCopilotHttpClient;
    private disposed = false;

    constructor(config: CopilotHttpConfig = { credential: { source: 'cli-config', account: 'active-cli-account' } }) {
        this.config = config ? { ...config, credential: config.credential ? { ...config.credential,
                ...(config.credential.source === 'cli-config' && typeof config.credential.account === 'object'
                    ? { account: Object.freeze({ ...config.credential.account }) } : {}) } : config.credential,
            bindings: config.bindings ? Object.fromEntries(Object.entries(config.bindings).map(([id, b]) =>
                [id, Object.freeze({ ...b, reportedModels: Object.freeze(b?.reportedModels ? [...b.reportedModels] : []),
                    reasoningEfforts: b?.reasoningEfforts ? Object.freeze([...b.reasoningEfforts]) : undefined })])) : undefined } : config;
    }
    /** Loaded on first use, so a missing addon fails a completion, not the provider. */
    private get native(): NativeCopilotHttpClient {
        this.nativeClient ??= new NativeCopilotHttpClient({ endpoint: this.config?.endpoint,
            trusted: !!this.config?.endpointPolicy, bindings: this.config?.bindings });
        return this.nativeClient;
    }
    private endpoint(): void {
        validateCredentialConfig(this.config?.credential);
        if (this.config.endpointPolicy) {
            let endpoint: URL;
            try { endpoint = new URL(this.config.endpoint ?? 'https://api.githubcopilot.com'); }
            catch { throw new CopilotDirectError('DIRECT_UNSUPPORTED_HOST', 'Invalid Copilot HTTP endpoint.'); }
            if (!this.config.endpointPolicy(endpoint))
                throw new CopilotDirectError('DIRECT_UNSUPPORTED_HOST', 'Unsupported Copilot HTTP endpoint.');
        }
        unwrap(this.native.checkEndpoint());
    }
    public binding(model: string): CopilotModelBinding {
        return unwrap(this.native.checkBinding(model));
    }
    public async isAvailable(model?: string): Promise<{ available: boolean; error?: string; errorCode?: string }> {
        try {
            if (!model) throw new CopilotDirectError('DIRECT_NOT_ELIGIBLE', 'Direct transforms require an explicit model.');
            this.binding(model);
            // Readiness uses the same credential path without catalog or inference requests.
            await this.run(10_000, undefined, async signal => {
                this.endpoint();
                const credential = await withAbort(readCopilotCredential(this.config.credential, signal), signal);
                unwrap(this.native.checkCredentialHost(credential.host));
            });
            return { available: true };
        } catch (error) {
            const failure = directError(error);
            return { available: false, error: failure.message, errorCode: failure.code };
        }
    }
    private async run<T>(timeoutMs: number, caller: AbortSignal | undefined, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
        if (this.disposed) throw new CopilotDirectError('DIRECT_CANCELLED', 'Copilot HTTP client has been disposed.');
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
            throw new CopilotDirectError('DIRECT_CONFIG_INVALID', 'Direct timeout must be a positive bounded integer.');
        const controller = new AbortController();
        const cancel = () => controller.abort(new CopilotDirectError('DIRECT_CANCELLED', 'Copilot completion was cancelled.'));
        if (caller?.aborted) cancel();
        else caller?.addEventListener('abort', cancel, { once: true });
        const timer = setTimeout(() => controller.abort(new CopilotDirectError('DIRECT_TIMEOUT', 'Copilot completion deadline expired.')), timeoutMs);
        this.active.add(controller);
        try {
            controller.signal.throwIfAborted();
            return await withAbort(action(controller.signal), controller.signal);
        } catch (error) { throw directError(controller.signal.aborted ? controller.signal.reason : error); }
        finally { clearTimeout(timer); caller?.removeEventListener('abort', cancel); this.active.delete(controller); }
    }
    public async complete(input: CopilotCompletionInput): Promise<CopilotCompletionResult> {
        input = { ...input, messages: Array.isArray(input.messages) ? input.messages.map(m => ({ ...m })) : input.messages };
        const start = Date.now();
        let prepared: CopilotHttpPrepared | undefined;
        let cacheHit = false;
        let outcome = 'success';
        let requestId: string | undefined;
        let reportedModel: string | undefined;
        try {
            return await this.run(input.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS, input.signal, async signal => {
                this.endpoint();
                // JSON drops undefined values, so the native checks also get the caller's own keys.
                const { signal: _signal, ...wire } = input;
                prepared = unwrap(this.native.prepare(wire, Object.keys(input)));
                const credential = await withAbort(readCopilotCredential(this.config.credential, signal), signal);
                const credentialEnd = Date.now();
                const done = unwrap(await withAbort(this.native.complete(prepared,
                    { ...credential, source: this.config.credential.source }, signal), signal));
                // A null result means the signal fired; `run` reports its reason.
                if (!done) { signal.throwIfAborted(); throw new CopilotDirectError('DIRECT_CANCELLED', 'Copilot completion was cancelled.'); }
                ({ cacheHit, requestId, reportedModel } = done);
                return {
                    text: done.text, requestedModel: input.model, effectiveModel: input.model, tokenUsage: done.tokenUsage,
                    diagnostics: { transport: 'direct', api: input.api, reportedModel: done.reportedModel,
                        durationMs: Date.now() - start, requestId: done.requestId, usageUnavailableReason: done.usageUnavailableReason,
                        totalNanoAiu: done.totalNanoAiu, tokenCounts: done.tokenCounts, cacheHit: done.cacheHit,
                        catalogEndpointMetadata: done.catalogEndpointMetadata,
                        timings: { credentialMs: credentialEnd - start, catalogMs: done.catalogMs, inferenceMs: done.inferenceMs } },
                };
            });
        } catch (error) {
            const failure = directError(error);
            failure.inferenceDispatched = prepared?.dispatched ?? false;
            outcome = failure.code;
            requestId = failure.requestId;
            throw failure;
        } finally {
            // Allow-listed fields only: no exception object, text, secrets, URL, or private cache key.
            getAIServiceLogger().debug({ provider: 'copilot', transport: 'direct', api: ['responses', 'chat-completions'].includes(input.api) ? input.api : undefined,
                model: this.knownModel(input.model) ? input.model : undefined,
                reportedModel, durationMs: Date.now() - start, outcome, cacheHit, requestId }, 'Copilot completion');
        }
    }
    private knownModel(model: unknown): boolean {
        try { return typeof model === 'string' && this.native.checkBinding(model).ok; } catch { return false; }
    }
    public cleanup(): void {
        for (const controller of this.active) controller.abort(new CopilotDirectError('DIRECT_CANCELLED', 'Copilot HTTP work was stopped.'));
        this.active.clear();
        this.nativeClient?.cleanup();
    }
    public dispose(): void { this.disposed = true; this.cleanup(); }
}
