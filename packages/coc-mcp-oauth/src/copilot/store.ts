import type { McpOAuthTokenStore } from '../types';
import { clearMcpServerAuth, getMcpOauthCacheDir, readMcpServerAccessToken, readMcpServerAuthInfo } from './token-cache';
import { runMcpOauthMaintenancePass, type MaintenancePassOptions } from './refresher';

export interface CopilotMcpOAuthStoreOptions extends Omit<MaintenancePassOptions, 'skipServerUrls'> {}

/**
 * The Copilot SDK's MCP OAuth cache (`~/.copilot/mcp-oauth-config/`) as an
 * {@link McpOAuthTokenStore}. The SDK writes the files; this store reads
 * them, deletes them on re-authenticate, and refreshes AAD tokens early.
 */
export function createCopilotMcpOAuthStore(options: CopilotMcpOAuthStoreOptions = {}): McpOAuthTokenStore {
    const { homeDir } = options;
    return {
        provider: 'copilot',
        location: getMcpOauthCacheDir(homeDir),
        getAuthInfo: (serverUrl, transport) => readMcpServerAuthInfo(serverUrl, transport, homeDir),
        getAccessToken: serverUrl => readMcpServerAccessToken(serverUrl, homeDir),
        clear: serverUrl => clearMcpServerAuth(serverUrl, homeDir),
        maintain: maintenance => runMcpOauthMaintenancePass({ ...options, ...maintenance }),
    };
}
