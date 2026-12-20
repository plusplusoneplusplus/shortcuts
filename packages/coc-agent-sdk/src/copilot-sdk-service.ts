/**
 * Copilot SDK Service — Facade
 *
 * Singleton lifecycle, constructor wiring, and single-delegation public stubs.
 * All business logic lives in the collaborator classes imported below.
 *
 * @see sdk-loader.ts        — SDK availability check
 * @see sdk-client-factory.ts — per-request CopilotClient spawning
 * @see session-manager.ts   — active-session tracking / abort
 * @see streaming-session.ts  — streaming state machine
 * @see model-registry.ts    — model definitions and live listing
 * @see stream-error-guard.ts — process-level ERR_STREAM_DESTROYED guard
 * @see request-runner.ts    — sendMessage / transform execution logic
 * @see image-converter.ts   — image-file → data-URL conversion
 */

import { CopilotHttpClient } from './copilot-http/client';
import { CopilotDirectError, directError } from './copilot-http/errors';
import { validateTransport } from './copilot-http/config';
import type { CopilotProviderConfig } from './copilot-http/types';
import type { CopilotClient } from '@github/copilot-sdk';
import { DEFAULT_MICROSOFT_CLIENT_ID } from '@plusplusoneplusplus/coc-native';
import { findSdkBinaryPath } from './sdk-loader';
import { loadCopilotSdk } from './sdk-esm-loader';
import { getAIServiceLogger } from './logger';
import { createSdkClient, getLastCopilotElectronSpawn } from './sdk-client-factory';
import { resolveCliStoredToken } from './cli-stored-token';
import {
    SendMessageOptions,
    type Attachment,
    SDKInvocationResult,
    SDKAvailabilityResult,
    approveAllPermissions,
    denyAllPermissions,
    type TokenUsage,
} from './types';
import type { ModelInfo } from '@plusplusoneplusplus/coc-native';
import { fetchModelsFromClient } from './model-registry';
export type { StreamingResult, IStreamableSession, StreamingState, StreamingSessionRunOptions, BackgroundTasksInfo } from './streaming-session';
import { SessionManager } from './session-manager';
import { StreamErrorGuard, isStreamDestroyedError } from './stream-error-guard';
import { RequestRunner } from './request-runner';
import type { ISDKService, TransformOptions, TransformResult, PrewarmOptions, RewindResult, CompactResult } from './sdk-service-interface';
import { sdkServiceRegistry, COPILOT_PROVIDER } from './sdk-service-registry';
import { WarmClientRegistry, makeWarmKey, WarmClientFactory } from './warm-client-registry';
import type { WarmStateChangeListener, WarmStatus } from './warm-client-registry';
import { WarmStatusBroadcaster } from './warm-status-broadcaster';
import { runWithWarmClient } from './warm-client-runner';
import { resolveWarmClientTtlMs, resolvePinnedWarmMax } from './warm-client-config';
import { DEFAULT_AI_TIMEOUT_MS, DEFAULT_AI_IDLE_TIMEOUT_MS } from './timeout-defaults';

// Re-export types that were previously exported from this file
export {
    MCPServerConfigBase,
    MCPLocalServerConfig,
    MCPRemoteServerConfig,
    MCPServerConfig,
    MCPControlOptions,
    SendMessageOptions,
    TokenUsage,
    SDKInvocationResult,
    SDKAvailabilityResult,
    PermissionRequest,
    PermissionRequestResult,
    PermissionHandler,
    approveAllPermissions,
    denyAllPermissions,
} from './types';

export { tryConvertImageFileToDataUrl, tryReadImageAsBase64 } from './image-converter';

export interface IAccountQuotaSnapshot {
    isUnlimitedEntitlement: boolean;
    entitlementRequests: number;
    usedRequests: number;
    usageAllowedWithExhaustedQuota: boolean;
    /** Remaining share of the entitlement as a fraction in [0, 1] (0.25 = 25%). */
    remainingPercentage: number;
    overage: number;
    resetDate?: string;
}

/**
 * The Copilot CLI reports `remainingPercentage` on a 0-100 scale; every
 * consumer of IAccountQuotaSnapshot expects a 0-1 fraction.
 */
export function normalizeCopilotAccountQuota(raw: IAccountQuotaResult): IAccountQuotaResult {
    const quotaSnapshots: Record<string, IAccountQuotaSnapshot> = {};
    for (const [type, snap] of Object.entries(raw?.quotaSnapshots ?? {})) {
        const pct = Number(snap.remainingPercentage);
        quotaSnapshots[type] = {
            ...snap,
            remainingPercentage: Number.isFinite(pct) ? Math.max(0, Math.min(1, pct / 100)) : pct,
        };
    }
    return { quotaSnapshots };
}

export interface IAccountQuotaResult {
    quotaSnapshots: Record<string, IAccountQuotaSnapshot>;
}

/**
 * Map the `@experimental` `HistoryCompactContextWindow` off a
 * `HistoryCompactResult` onto {@link CompactResult.contextUsage}. The provider's
 * field names line up one-for-one with the five context fields CoC persists, so
 * this is a straight copy of whichever ones the reply actually carries.
 *
 * Returns `undefined` when the field is absent (older SDK builds) or carries no
 * usable numbers, which routes the caller onto the subtraction fallback.
 */
function mapCopilotCompactContextWindow(contextWindow: unknown): Partial<TokenUsage> | undefined {
    if (!contextWindow || typeof contextWindow !== 'object') return undefined;
    const cw = contextWindow as Record<string, unknown>;
    const num = (value: unknown): number | undefined =>
        typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
    const usage: Partial<TokenUsage> = {};
    const tokenLimit = num(cw.tokenLimit);
    const currentTokens = num(cw.currentTokens);
    const systemTokens = num(cw.systemTokens);
    const toolDefinitionsTokens = num(cw.toolDefinitionsTokens);
    const conversationTokens = num(cw.conversationTokens);
    if (tokenLimit != null) usage.tokenLimit = tokenLimit;
    if (currentTokens != null) usage.currentTokens = currentTokens;
    if (systemTokens != null) usage.systemTokens = systemTokens;
    if (toolDefinitionsTokens != null) usage.toolDefinitionsTokens = toolDefinitionsTokens;
    if (conversationTokens != null) usage.conversationTokens = conversationTokens;
    return Object.keys(usage).length > 0 ? usage : undefined;
}

export class CopilotSDKService implements ISDKService {
    private static instance: CopilotSDKService | null = null;

    private availabilityCache: SDKAvailabilityResult | null = null;
    private disposed = false;

    private readonly sessionManager = new SessionManager();
    private readonly streamErrorGuard = new StreamErrorGuard();
    private readonly requestRunner: RequestRunner;
    private readonly warmRegistry: WarmClientRegistry;
    /** Fan-out for warm-client state transitions to external observers (e.g. SSE bridge). */
    private readonly warmStatus = new WarmStatusBroadcaster();

    private static readonly DEFAULT_TIMEOUT_MS = DEFAULT_AI_TIMEOUT_MS;
    private static readonly DEFAULT_IDLE_TIMEOUT_MS = DEFAULT_AI_IDLE_TIMEOUT_MS;

    private transformTransport: unknown;
    private httpClient?: CopilotHttpClient;

    public constructor(config: CopilotProviderConfig = {}) {
        this.transformTransport = config.transformTransport ?? 'sdk';
        if (this.transformTransport === 'direct') this.httpClient = new CopilotHttpClient(config.direct);
        this.requestRunner = new RequestRunner(
            () => this.isAvailable(),
            (cwd, env) => this.createClient(cwd, env),
            this.sessionManager,
            CopilotSDKService.DEFAULT_TIMEOUT_MS,
            CopilotSDKService.DEFAULT_IDLE_TIMEOUT_MS,
        );
        this.warmRegistry = new WarmClientRegistry({
            ttlMs: resolveWarmClientTtlMs(),
            maxPinned: resolvePinnedWarmMax(),
            logger: getAIServiceLogger(),
            onStateChange: this.warmStatus.emit,
        });
    }

    /** Configure installation-wide one-shot transport at server startup. Agent calls stay on SDK. */
    public configureTransformTransport(transport: 'sdk' | 'direct'): void {
        validateTransport(transport);
        if (this.disposed) throw new Error('CopilotSDKService has been disposed');
        if (transport === this.transformTransport) return;
        this.httpClient?.dispose();
        this.httpClient = transport === 'direct' ? new CopilotHttpClient() : undefined;
        this.transformTransport = transport;
    }

    public static getInstance(): CopilotSDKService {
        if (!CopilotSDKService.instance) {
            CopilotSDKService.instance = new CopilotSDKService();
        }
        if (!sdkServiceRegistry.has(COPILOT_PROVIDER)) {
            sdkServiceRegistry.register(COPILOT_PROVIDER, CopilotSDKService.instance);
        }
        return CopilotSDKService.instance;
    }

    public static resetInstance(): void {
        if (CopilotSDKService.instance) {
            CopilotSDKService.instance.dispose();
            CopilotSDKService.instance = null;
            sdkServiceRegistry.unregister(COPILOT_PROVIDER);
        }
        // Re-register a fresh instance immediately so callers can always resolve
        // the provider via sdkServiceRegistry.getOrThrow(COPILOT_PROVIDER) after
        // a reset without needing to call getInstance() first.
        CopilotSDKService.getInstance();
    }

    public async isAvailable(): Promise<SDKAvailabilityResult> {
        if (this.disposed) return { available: false, error: 'Service has been disposed' };
        if (this.availabilityCache) return this.availabilityCache;
        const aiLog = getAIServiceLogger();
        aiLog.debug('Checking SDK availability');
        const sdkPath = findSdkBinaryPath();
        if (!sdkPath) {
            this.availabilityCache = { available: false, error: 'Copilot SDK not found. Please ensure @github/copilot-sdk is installed.' };
            aiLog.debug('SDK not found');
            return this.availabilityCache;
        }
        try {
            await loadCopilotSdk();
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.availabilityCache = { available: false, error: `Failed to load Copilot SDK: ${msg}` };
            aiLog.error({ err }, 'Failed to load Copilot SDK ESM module');
            return this.availabilityCache;
        }
        this.streamErrorGuard.install();
        this.availabilityCache = { available: true, sdkPath };
        aiLog.debug({ sdkPath }, 'SDK available');
        return this.availabilityCache;
    }

    private requireDirectOptions(options: TransformOptions = {}): void {
        validateTransport(this.transformTransport);
        if (typeof options.model !== 'string' || !options.model || options.loadDefaultMcpConfig === true
            || (options.loadDefaultMcpConfig !== undefined && typeof options.loadDefaultMcpConfig !== 'boolean')
            || (options.onPermissionRequest !== undefined && typeof options.onPermissionRequest !== 'function')
            || Object.keys(options).some(key => !['model', 'timeoutMs', 'cwd', 'signal', 'loadDefaultMcpConfig', 'onPermissionRequest'].includes(key)))
            throw new CopilotDirectError('DIRECT_NOT_ELIGIBLE', 'Direct transforms require an explicit model and stateless text options without ambient MCP.');
        if (['COPILOT_PROVIDER_BASE_URL', 'COPILOT_PROVIDER_API_KEY', 'COPILOT_PROVIDER_TYPE', 'COPILOT_OFFLINE'].some(key => process.env[key] !== undefined))
            throw new CopilotDirectError('DIRECT_CONFIG_INVALID', 'Direct transforms are incompatible with BYOK or offline configuration.');
        if (!this.httpClient) throw new CopilotDirectError('DIRECT_CONFIG_INVALID', 'Direct credential configuration is required.');
        this.httpClient.binding(options.model);
    }

    public async isTransformAvailable(options?: TransformOptions): Promise<SDKAvailabilityResult> {
        if (this.disposed) return { available: false, error: 'Service has been disposed' };
        try {
            validateTransport(this.transformTransport);
            if (this.transformTransport === 'sdk') return this.isAvailable();
            this.requireDirectOptions(options);
            return this.httpClient!.isAvailable(options?.model);
        } catch (error) {
            const failure = directError(error);
            return { available: false, error: failure.message, errorCode: failure.code };
        }
    }

    public clearAvailabilityCache(): void { this.availabilityCache = null; }

    public static isStreamDestroyedError(errorMessage: string): boolean {
        return isStreamDestroyedError(errorMessage);
    }

    public async createClient(cwd?: string, env?: Record<string, string>): Promise<CopilotClient> {
        if (this.disposed) throw new Error('CopilotSDKService has been disposed');
        const gitHubToken = await resolveCliStoredToken(() => createSdkClient());
        if (this.disposed) throw new Error('CopilotSDKService has been disposed');
        return createSdkClient({
            workingDirectory: cwd,
            ...(env && Object.keys(env).length > 0 ? { env } : {}),
            entra: { clientId: DEFAULT_MICROSOFT_CLIENT_ID },
            ...(gitHubToken ? { gitHubToken } : {}),
        });
    }

    /**
     * Fork an existing SDK session, creating a new session pre-loaded with
     * the full conversation history of the source.
     * @returns The new forked session ID.
     */
    public async forkSession(sdkSessionId: string): Promise<string> {
        if (this.disposed) throw new Error('CopilotSDKService has been disposed');
        const client = await this.createClient();
        try {
            await client.start();
            const result = await (client as any).rpc.sessions.fork({ sessionId: sdkSessionId });
            return result.sessionId;
        } finally {
            await client.stop();
        }
    }

    /**
     * Rewind (destructively truncate) a Copilot SDK session's persisted history
     * to a given event id (AC-02). Resumes the session, calls
     * `rpc.history.truncate({ eventId })` — removing that event and everything
     * after it — then disconnects the session and stops the throwaway client.
     *
     * Resume runs with all permissions denied (truncation invokes no tools) and
     * deliberately does NOT fall back to `createSession`: an unresumable session
     * (e.g. state missing on disk) must surface as a thrown error so the backend
     * (AC-03) can reject the rewind, never silently create a new empty session.
     */
    public async rewindSession(sdkSessionId: string, eventId: string): Promise<RewindResult> {
        if (this.disposed) throw new Error('CopilotSDKService has been disposed');
        const availability = await this.isAvailable();
        if (!availability.available) throw new Error(availability.error ?? 'Copilot SDK is not available');
        const client = await this.createClient();
        try {
            await client.start();
            const session = await client.resumeSession(sdkSessionId, {
                onPermissionRequest: denyAllPermissions,
            });
            try {
                const result = await (session as any).rpc.history.truncate({ eventId });
                return { eventsRemoved: result?.eventsRemoved ?? 0, upToEventId: eventId };
            } finally {
                await session.disconnect();
            }
        } finally {
            await client.stop();
        }
    }

    /**
     * Compact (summarize) a Copilot SDK session's live history to reclaim model
     * context for the next turn (AC-02). Resumes the session and calls
     * `rpc.history.compact({ customInstructions })`, mapping the outcome to a
     * provider-agnostic {@link CompactResult}.
     *
     * Client lifecycle is warm-first, cold-fallback:
     *   - Warm hit: borrow a parked, idle warm client, resume → compact →
     *     disconnect the session, and LEAVE the client warm — it is owned by the
     *     registry, so {@link CopilotClient.stop} is never called on it.
     *   - Cold miss: cold-start a throwaway client, start → resume → compact →
     *     disconnect → `stop()` it, and do NOT insert it into the warm pool.
     *
     * Like {@link rewindSession}, resume runs with all permissions denied
     * (compaction invokes no tools) and never falls back to `createSession`: an
     * unresumable session surfaces as a thrown error. The `rpc.history.compact`
     * RPC is `@experimental`; if it is unavailable the call rejects and the
     * backend (AC-04) maps it to a clear failure.
     */
    public async compactSession(sdkSessionId: string, customInstructions?: string): Promise<CompactResult> {
        if (this.disposed) throw new Error('CopilotSDKService has been disposed');
        const availability = await this.isAvailable();
        if (!availability.available) throw new Error(availability.error ?? 'Copilot SDK is not available');

        // Warm-first: reuse a parked, idle live process when one exists. The
        // handle is owned by the registry — resume/compact/disconnect the
        // per-op session but never stop the client.
        const warmHandle = this.warmRegistry.peekIdleWarmHandle();
        if (warmHandle) {
            const client = warmHandle.client as CopilotClient;
            const session = await client.resumeSession(sdkSessionId, {
                onPermissionRequest: denyAllPermissions,
            });
            try {
                return await this.runHistoryCompact(session, customInstructions);
            } finally {
                await session.disconnect();
            }
        }

        // Cold fallback: a throwaway client, stopped after use and never pooled.
        const client = await this.createClient();
        try {
            await client.start();
            const session = await client.resumeSession(sdkSessionId, {
                onPermissionRequest: denyAllPermissions,
            });
            try {
                return await this.runHistoryCompact(session, customInstructions);
            } finally {
                await session.disconnect();
            }
        } finally {
            await client.stop();
        }
    }

    /**
     * Invoke the resumed session's `rpc.history.compact` and map the
     * `@experimental` `HistoryCompactResult` to {@link CompactResult}. Sends
     * `customInstructions` only when non-empty so a blank/omitted instruction
     * sends `{}`.
     */
    private async runHistoryCompact(session: unknown, customInstructions?: string): Promise<CompactResult> {
        const request = customInstructions ? { customInstructions } : {};
        const result = await (session as any).rpc.history.compact(request);
        const contextUsage = mapCopilotCompactContextWindow(result?.contextWindow);
        return {
            success: result?.success ?? false,
            tokensRemoved: result?.tokensRemoved ?? 0,
            messagesRemoved: result?.messagesRemoved ?? 0,
            summaryContent: result?.summaryContent,
            ...(contextUsage ? { contextUsage } : {}),
        };
    }

    public async listModels(): Promise<ModelInfo[]> {
        if (this.disposed) throw new Error('CopilotSDKService has been disposed');
        const availability = await this.isAvailable();
        if (!availability.available) throw new Error(availability.error ?? 'Copilot SDK is not available');
        return fetchModelsFromClient(await this.createClient());
    }

    public async getAccountQuota(gitHubToken?: string): Promise<IAccountQuotaResult> {
        if (this.disposed) throw new Error('CopilotSDKService has been disposed');
        const availability = await this.isAvailable();
        if (!availability.available) throw new Error(availability.error ?? 'Copilot SDK is not available');
        const client = await this.createClient();
        try {
            await client.start();
            const params = gitHubToken ? { gitHubToken } : {};
            const result = await (client as any).rpc.account.getQuota(params);
            return normalizeCopilotAccountQuota(result as IAccountQuotaResult);
        } catch (err) {
            // Under Electron the CLI is launched via a resolved node runtime;
            // append how it was spawned so a packaged-desktop failure (e.g. the
            // CLI rejecting an argument) is diagnosable from the error alone.
            const spawn = getLastCopilotElectronSpawn();
            if (spawn) {
                const message = err instanceof Error ? err.message : String(err);
                throw new Error(
                    `${message} [copilot CLI spawn: mode=${spawn.mode}, node=${spawn.nodeRuntime}, cli=${spawn.cliPath}]`,
                );
            }
            throw err;
        } finally {
            await client.stop();
        }
    }

    public async sendMessage(options: SendMessageOptions): Promise<SDKInvocationResult> {
        // Cold path: the turn did not opt into warming, warming is disabled
        // (TTL <= 0), or the caller supplied its own client (it owns that
        // lifecycle). One-shot jobs (transform/title-gen) never set keepWarm, so
        // they always land here.
        if (!options.keepWarm || !this.warmRegistry.warmingEnabled || options.client) {
            return this.requestRunner.send(options);
        }
        if (!options.warmKey) {
            getAIServiceLogger().warn(
                { provider: COPILOT_PROVIDER, workingDirectory: options.workingDirectory },
                'Warm client requested without warmKey; running cold',
            );
            return this.requestRunner.send(options);
        }
        return this.sendWarm(options);
    }

    /**
     * Run a warm-eligible turn: reuse the live client process for this
     * `(provider, warmKey)` when one is parked, otherwise cold-start
     * and park it for the next turn. The client is injected as
     * `options.client` so `RequestRunner` skips `client.stop()` — a fresh
     * session is still created/resumed and disconnected per turn, so
     * conversation continuity is unaffected.
     */
    private async sendWarm(options: SendMessageOptions): Promise<SDKInvocationResult> {
        const aiLog = getAIServiceLogger();
        const key = makeWarmKey(COPILOT_PROVIDER, options.warmKey);

        return runWithWarmClient({
            registry: this.warmRegistry,
            key,
            pin: options.pinWarm === true,
            factory: this.buildWarmFactory(options.workingDirectory, options.environmentVariables),
            logger: aiLog,
            coldFallback: () => this.requestRunner.send(options),
            run: async (handle, warmHit) => {
                aiLog.debug(
                    { key, provider: COPILOT_PROVIDER, warmKey: options.warmKey, workingDirectory: options.workingDirectory, warmHit },
                    warmHit ? 'Warm client hit — reusing live process' : 'Warm client miss — cold start',
                );
                const result = await this.requestRunner.send({
                    ...options,
                    client: handle.client as CopilotClient,
                });
                // Keep the client warm only on a clean, un-aborted success;
                // abort/interrupt/error tears it down.
                const keepWarm = result.success === true && options.signal?.aborted !== true;
                return { result, keepWarm };
            },
        });
    }

    /**
     * Build the warm-client factory for a working directory. Shared by
     * {@link sendWarm} (cold-miss path) and {@link prewarm} so both spin up an
     * identical client under the same key — guaranteeing a prewarmed process is
     * reused by the next send rather than duplicated.
     */
    private buildWarmFactory(workingDirectory?: string, env?: Record<string, string>): WarmClientFactory {
        return async () => {
            const client = await this.createClient(workingDirectory, env);
            // Spawn/connect the process eagerly so the warm client is truly warm
            // (start() is idempotent and is otherwise lazily called by the first
            // createSession()).
            await client.start();
            return { client, stop: async () => { await client.stop(); } };
        };
    }

    /**
     * Pre-warm the Copilot client process for the next turn without creating a
     * session (AC-04). Idempotent and best-effort: no-ops when warming is
     * disabled (TTL <= 0), when the SDK is unavailable, or while a turn is in
     * flight on the same key (handled by the registry). The client is parked
     * under `makeWarmKey(COPILOT_PROVIDER, warmKey)` so the next
     * {@link sendMessage} reuses it; a send arriving mid-warm attaches to the
     * in-flight warming.
     */
    public async prewarm(options: PrewarmOptions): Promise<void> {
        if (this.disposed || !this.warmRegistry.warmingEnabled) return;
        if (!options.warmKey) {
            getAIServiceLogger().warn(
                { provider: COPILOT_PROVIDER, workingDirectory: options.workingDirectory },
                'Prewarm requested without warmKey; skipping',
            );
            return;
        }
        const availability = await this.isAvailable();
        if (!availability.available) return;
        const key = makeWarmKey(COPILOT_PROVIDER, options.warmKey);
        await this.warmRegistry.prewarm(key, this.buildWarmFactory(options.workingDirectory, options.environmentVariables), { pin: options.pinWarm === true });
    }

    /**
     * Current warm {@link WarmStatus} for a conversation's `(copilot, warmKey)` key —
     * the synchronous snapshot read used by the CoC SSE bridge to emit an initial
     * warm-status frame. Uses the same key as {@link prewarm}, so a freshly
     * subscribed stream sees the live state (`warm`/`active`/`warming`/`cold`).
     */
    public getWarmStatus(options: PrewarmOptions): WarmStatus {
        if (!options.warmKey) return 'cold';
        return this.warmRegistry.getStatus(makeWarmKey(COPILOT_PROVIDER, options.warmKey));
    }

    /**
     * Subscribe to warm-client state transitions for this service's registry.
     * The listener receives `(key, status)` on every change, where `key` is
     * `makeWarmKey(COPILOT_PROVIDER, warmKey)`. Used by the CoC SSE
     * bridge to push warm status to the SPA indicator. Returns an unsubscribe
     * function.
     */
    public onWarmStatusChange(listener: WarmStateChangeListener): () => void {
        return this.warmStatus.subscribe(listener);
    }

    /**
     * Evict the warm client parked for a conversation's `(copilot, warmKey)` key
     * (AC-03). Called after a destructive history rewind so the next send resumes
     * the freshly-truncated session from a cold client instead of reusing a warm
     * client whose in-memory session view is now stale. Uses the same key as
     * {@link prewarm}. Idempotent and best-effort: evicting an absent key is a
     * quiet no-op (the registry handles that).
     */
    public async evictWarm(options: PrewarmOptions): Promise<void> {
        if (!options.warmKey) return;
        await this.warmRegistry.evict(makeWarmKey(COPILOT_PROVIDER, options.warmKey));
    }

    public async abortSession(sessionId: string): Promise<boolean> {
        return this.sessionManager.abort(sessionId);
    }

    /**
     * Soft-abort a running session (Esc+Esc equivalent).
     * Calls session.abort() to stop in-flight work, then the streaming promise
     * settles with a partial result. The session stays alive for potential reuse.
     */
    public async softAbortSession(sessionId: string): Promise<boolean> {
        return this.sessionManager.softAbort(sessionId);
    }

    /**
     * Steer a running turn by injecting an immediate message.
     * Returns true only when the turn accepted it; false when no turn is
     * running or the turn is already settling, so the caller can queue.
     */
    public async steerSession(sessionId: string, prompt: string, attachments?: Attachment[]): Promise<boolean> {
        return attachments?.length ? this.sessionManager.steer(sessionId, prompt, attachments) : this.sessionManager.steer(sessionId, prompt);
    }

    public hasActiveSession(sessionId: string): boolean { return this.sessionManager.has(sessionId); }

    public getActiveSessionCount(): number { return this.sessionManager.count(); }

    public async cleanup(): Promise<void> {
        this.httpClient?.cleanup();
        const aiLog = getAIServiceLogger();
        aiLog.debug('Cleaning up SDK service');
        await this.sessionManager.abortAll();
        // Stop every warm client so no provider child process outlives the service.
        await this.warmRegistry.evictAll();
        // Drop warm-status subscribers so no bridge holds a stale service reference.
        this.warmStatus.clear();
        this.streamErrorGuard.remove();
        this.availabilityCache = null;
    }

    public async transform(
        input: string,
        options?: TransformOptions,
    ): Promise<TransformResult> {
        try {
            if (this.disposed) throw new CopilotDirectError('DIRECT_CANCELLED', 'Copilot service has been disposed.');
            validateTransport(this.transformTransport);
            if (this.transformTransport === 'sdk') return this.requestRunner.transform(input, options, this.sendMessage.bind(this));
            this.requireDirectOptions(options);
            if (typeof input !== 'string') throw new CopilotDirectError('DIRECT_NOT_ELIGIBLE', 'Direct transforms accept text only.');
            const model = options!.model!;
            const result = await this.httpClient!.complete({ model, api: this.httpClient!.binding(model).api,
                messages: [{ role: 'user', content: input }], timeoutMs: options?.timeoutMs, signal: options?.signal });
            return { success: true, text: result.text, effectiveModel: result.effectiveModel,
                tokenUsage: result.tokenUsage, providerDiagnostics: result.diagnostics };
        } catch (error) {
            const failure = directError(error);
            return { success: false, text: '', error: failure.message, errorCode: failure.code,
                inferenceDispatched: failure.inferenceDispatched, requestId: failure.requestId };
        }
    }

    public dispose(): void {
        this.disposed = true;
        this.httpClient?.dispose();
        this.streamErrorGuard.remove();
        this.cleanup().catch(() => {});
    }
}

// ============================================================================
// Convenience Functions
// ============================================================================

export function resetCopilotSDKService(): void {
    CopilotSDKService.resetInstance();
}

// Make the default provider available to fresh CLI processes that import Forge
// and then resolve providers through sdkServiceRegistry.
CopilotSDKService.getInstance();
