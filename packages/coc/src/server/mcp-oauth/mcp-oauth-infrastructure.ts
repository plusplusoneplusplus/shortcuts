import {
    startMcpOauthMaintenanceTimer,
    type MaintenanceTimerHandle,
    type MaintenanceTimerOptions,
} from '@plusplusoneplusplus/coc-native';
import { loadDefaultMcpConfig } from '../../agents';
import { pendingSignIns, type PendingSignIns } from './pending-sign-ins';
import { isTeamsMcpServer } from '../messaging/teams-native-auth';

export interface McpOauthInfrastructure {
    manager: PendingSignIns;
    refreshTimer?: MaintenanceTimerHandle;
    dispose: () => void;
}

export interface CreateMcpOauthInfrastructureOptions {
    autoRefresh?: { enabled: boolean } & Omit<MaintenanceTimerOptions, 'logger' | 'exchangeRefreshToken' | 'now' | 'skipServerUrls'>;
}

/**
 * URLs of the configured Teams MCP servers. CoC signs in to those natively
 * (TeamsOAuthCredential), so the Copilot cache maintenance leaves them alone.
 */
export function nativeTeamsMcpServerUrls(): string[] {
    return Object.entries(loadDefaultMcpConfig().mcpServers)
        .filter(([name, config]) => isTeamsMcpServer(name, config))
        .map(([, config]) => (config as { url: string }).url);
}

export function createMcpOauthInfrastructure(
    options: CreateMcpOauthInfrastructureOptions = {},
): McpOauthInfrastructure {
    const { autoRefresh } = options;
    const manager = pendingSignIns();
    const refreshTimer = autoRefresh?.enabled
        ? startMcpOauthMaintenanceTimer({
            homeDir: autoRefresh.homeDir,
            expiryWindowSeconds: autoRefresh.expiryWindowSeconds,
            intervalMs: autoRefresh.intervalMs,
            runOnStart: autoRefresh.runOnStart,
            skipServerUrls: nativeTeamsMcpServerUrls,
        })
        : undefined;
    return {
        manager,
        refreshTimer,
        dispose: () => {
            refreshTimer?.stop();
            manager.clear();
        },
    };
}
