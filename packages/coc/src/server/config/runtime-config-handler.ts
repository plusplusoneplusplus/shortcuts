/**
 * The dashboard's runtime config: feature flags from the live
 * RuntimeConfigService, embedded in the served HTML and answered fresh by
 * ServerService.GetServer (Server.features) so admin changes apply without a
 * reload.
 */

import type { RuntimeConfigService } from '../../config/runtime-config-service';
import type { RuntimeDashboardConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { shortenHostname } from '../core/hostname-utils';
import { buildRuntimeFeatureFlags } from '@plusplusoneplusplus/coc-native';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';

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
        chatHistoryPagingEnabled: true,
    } as RuntimeDashboardConfig['features'];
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
