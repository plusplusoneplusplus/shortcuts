/**
 * Agent-provider quota cache.
 *
 * Keeps the expensive provider quota lookups behind ExtensionService.ListExtensions (`provider_quota`)
 * single-flighted and periodically refreshed.
 */

import type { AgentProvidersQuotaResponse, ProviderQuotaType } from '@plusplusoneplusplus/coc-shared/coc';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { IAccountQuotaResult } from '../../agents';
import type { RuntimeConfigService } from '../../config/runtime-config-service';

export const AGENT_PROVIDERS_QUOTA_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

interface AccountQuotaService {
    getAccountQuota(): Promise<IAccountQuotaResult>;
}

export interface AgentProvidersQuotaContext {
    runtimeConfigService: RuntimeConfigService;
    /** Optional getter for Copilot account quota. Copilot is always queried. */
    getCopilotSdkService?: () => AccountQuotaService | undefined;
    /** Optional getter for Codex account quota. Queried only when Codex is enabled. */
    getCodexSdkService?: () => AccountQuotaService | undefined;
    /** Optional getter for Claude account quota. Queried only when Claude is enabled. */
    getClaudeSdkService?: () => AccountQuotaService | undefined;
}

export interface AgentProvidersQuotaCacheOptions {
    refreshIntervalMs?: number;
    now?: () => Date;
    /** Reads the usage in place of the providers' services. */
    read?: () => Promise<AgentProvidersQuotaResponse>;
}

export interface AgentProvidersQuotaGetOptions {
    force?: boolean;
    refreshIfStale?: boolean;
}

export function quotaResultToProviderQuotaTypes(result: IAccountQuotaResult): ProviderQuotaType[] {
    return Object.entries(result.quotaSnapshots).map(
        ([type, snap]) => ({
            type,
            isUnlimitedEntitlement: snap.isUnlimitedEntitlement,
            usedRequests: snap.usedRequests,
            entitlementRequests: snap.entitlementRequests,
            remainingPercentage: snap.remainingPercentage,
            usageAllowedWithExhaustedQuota: snap.usageAllowedWithExhaustedQuota,
            overage: snap.overage,
            resetDate: snap.resetDate,
        }),
    );
}

export async function fetchAgentProvidersQuota(ctx: AgentProvidersQuotaContext): Promise<AgentProvidersQuotaResponse> {
    const config = ctx.runtimeConfigService.config;
    const codexEnabled = config.codex?.enabled ?? false;
    const claudeEnabled = config.claude?.enabled ?? false;

    type ProviderQuota = AgentProvidersQuotaResponse['providers'][number];

    // Each provider's lookup can start a CLI or make a network call; ask them
    // all at once instead of one after another. The list keeps its order.
    const copilot = (async (): Promise<ProviderQuota> => {
        try {
            const sdkService = ctx.getCopilotSdkService?.();
            if (!sdkService) return { id: 'copilot', quotaTypes: [], error: 'Copilot SDK service not available' };
            const result = await sdkService.getAccountQuota();
            return { id: 'copilot', quotaTypes: quotaResultToProviderQuotaTypes(result) };
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            return { id: 'copilot', quotaTypes: [], error: msg };
        }
    })();

    const codex = codexEnabled ? (async (): Promise<ProviderQuota> => {
        try {
            const codexService = ctx.getCodexSdkService?.();
            if (!codexService) return { id: 'codex', quotaTypes: [] };
            const result = await codexService.getAccountQuota();
            return { id: 'codex', quotaTypes: quotaResultToProviderQuotaTypes(result) };
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            return { id: 'codex', quotaTypes: [], error: msg };
        }
    })() : undefined;

    const claude = claudeEnabled ? (async (): Promise<ProviderQuota> => {
        try {
            const claudeService = ctx.getClaudeSdkService?.();
            if (!claudeService) return { id: 'claude', quotaTypes: [] };
            const result = await claudeService.getAccountQuota();
            const quotaTypes = quotaResultToProviderQuotaTypes(result);
            if (quotaTypes.length === 0) {
                getLogger().debug(LogCategory.AI, '[ClaudeQuota] No quota snapshots to report — emitting claude entry with empty quotaTypes');
            }
            return { id: 'claude', quotaTypes };
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            getLogger().warn(LogCategory.AI, `[ClaudeQuota] quota lookup failed: ${msg}`);
            return { id: 'claude', quotaTypes: [], error: msg };
        }
    })() : undefined;

    const providers: AgentProvidersQuotaResponse['providers'] = (await Promise.all([copilot, codex, claude]))
        .filter((entry): entry is ProviderQuota => entry !== undefined);

    if (config.freehand?.enabled ?? false) {
        // Freehand has no quota API either.
        providers.push({ id: 'freehand', quotaTypes: [] });
    }

    return { providers, lastUpdated: null };
}

export class AgentProvidersQuotaCache {
    private cachedResponse: AgentProvidersQuotaResponse | null = null;
    private refreshPromise: Promise<AgentProvidersQuotaResponse> | null = null;
    private refreshTimer: ReturnType<typeof setInterval> | null = null;
    private readonly refreshIntervalMs: number;
    private readonly now: () => Date;

    constructor(
        private readonly ctx: AgentProvidersQuotaContext,
        private readonly options: AgentProvidersQuotaCacheOptions = {},
    ) {
        this.refreshIntervalMs = options.refreshIntervalMs ?? AGENT_PROVIDERS_QUOTA_REFRESH_INTERVAL_MS;
        this.now = options.now ?? (() => new Date());
    }

    start(): void {
        if (this.refreshTimer) {
            return;
        }
        this.refreshTimer = setInterval(() => {
            void this.refresh().catch((error: unknown) => {
                const message = error instanceof Error ? error.message : String(error);
                getLogger().warn(LogCategory.AI, `[AgentProvidersQuotaCache] background refresh failed: ${message}`);
            });
        }, this.refreshIntervalMs);
        const timer = this.refreshTimer;
        if (typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') {
            timer.unref();
        }
    }

    dispose(): void {
        if (!this.refreshTimer) {
            return;
        }
        clearInterval(this.refreshTimer);
        this.refreshTimer = null;
    }

    async get(options: AgentProvidersQuotaGetOptions = {}): Promise<AgentProvidersQuotaResponse> {
        if (!options.force && this.cachedResponse && !(options.refreshIfStale && this.isStale())) {
            return this.cachedResponse;
        }
        return this.refresh();
    }

    getCached(): AgentProvidersQuotaResponse | null {
        return this.cachedResponse;
    }

    /** Keep usage that was read elsewhere. */
    accept(response: AgentProvidersQuotaResponse): void {
        this.cachedResponse = response;
    }

    isStale(): boolean {
        if (!this.cachedResponse?.lastUpdated) {
            return true;
        }
        const lastUpdatedMs = Date.parse(this.cachedResponse.lastUpdated);
        if (!Number.isFinite(lastUpdatedMs)) {
            return true;
        }
        return this.now().getTime() - lastUpdatedMs >= this.refreshIntervalMs;
    }

    refresh(): Promise<AgentProvidersQuotaResponse> {
        if (this.refreshPromise) {
            return this.refreshPromise;
        }
        const refreshPromise = (async () => {
            const { read } = this.options;
            const response: AgentProvidersQuotaResponse = read ? await read() : {
                ...await fetchAgentProvidersQuota(this.ctx),
                lastUpdated: this.now().toISOString(),
            };
            this.cachedResponse = response;
            return response;
        })().finally(() => {
            if (this.refreshPromise === refreshPromise) {
                this.refreshPromise = null;
            }
        });
        this.refreshPromise = refreshPromise;
        return refreshPromise;
    }
}
