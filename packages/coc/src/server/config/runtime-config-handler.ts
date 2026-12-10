/**
 * Exposes GET /api/config/runtime so the SPA can fetch current feature
 * flags from the RuntimeConfigService instead of relying on stale
 * HTML-embedded window.__DASHBOARD_CONFIG__.
 */

import type { Route } from '../types';
import type { RuntimeConfigService } from '../../config/runtime-config-service';
import { sendJson } from '../shared/router';
import type { RuntimeDashboardConfig } from '@plusplusoneplusplus/coc-client';
import { shortenHostname } from '../core/hostname-utils';
import { buildRuntimeFeatureFlags } from '@plusplusoneplusplus/coc-client';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-client';
import { resolveWarmPrewarmDebounceMs, resolveWarmClientTtlMs } from '@plusplusoneplusplus/coc-agent-sdk';

/**
 * Build the dashboard feature-flag map for a (possibly partial) config.
 * Registry-driven: every admin setting with a `runtimeFlag` is included
 * automatically. Flags not backed by an admin setting are added by hand here.
 */
export function buildRuntimeFeatures(config: Partial<ResolvedCLIConfig>): RuntimeDashboardConfig['features'] {
    return {
        ...buildRuntimeFeatureFlags(config),
        gitCommitLookupEnabled: config.features?.gitCommitLookup ?? false,
        // Capability signals, not settings: remote dashboards check them
        // because owners older than these features do not advertise them.
        sentinelNextStepsEnabled: true,
        sentinelTargetAutocompleteEnabled: true,
        chatHistoryPagingEnabled: true,
        // Env-driven (COC_WARM_PREWARM_DEBOUNCE_MS), mirroring the warm-client
        // idle TTL. Surfaced so useTypingPrewarmClient debounces by the configured
        // window instead of a hardcoded default. Not an admin/CLI setting.
        prewarmDebounceMs: resolveWarmPrewarmDebounceMs(),
        // Env-driven (COC_WARM_CLIENT_TTL_MS). Surfaced with runtime config for
        // warm-client UI/runtime consumers. `0` means warming is disabled. Not an
        // admin/CLI setting.
        warmClientTtlMs: resolveWarmClientTtlMs(),
    } as RuntimeDashboardConfig['features'];
}

export interface RuntimeConfigRouteOptions {
    runtimeConfigService: RuntimeConfigService;
    hostname: string;
    bindAddress: string;
}

export function buildRuntimeDashboardConfig(
    runtimeConfigService: RuntimeConfigService,
    hostname: string,
    bindAddress: string,
): RuntimeDashboardConfig {
    const config = runtimeConfigService.config;
    return {
        revision: runtimeConfigService.revision,
        features: buildRuntimeFeatures(config),
        hostname: config.serve?.serverName || shortenHostname(hostname),
        bindAddress,
    };
}

export function registerRuntimeConfigRoutes(
    routes: Route[],
    options: RuntimeConfigRouteOptions,
): void {
    const { runtimeConfigService, hostname, bindAddress } = options;

    routes.push({
        method: 'GET',
        pattern: '/api/config/runtime',
        handler: (_req, res) => {
            const response = buildRuntimeDashboardConfig(
                runtimeConfigService,
                hostname,
                bindAddress,
            );
            sendJson(res, response);
        },
    });
}
