/**
 * Creates the TerminalWebSocketServer (which internally owns a
 * TerminalSessionManager) and returns both references. Returns `undefined`
 * when the feature is disabled via config or the terminal module cannot load.
 *
 * Follows the same factory pattern as queue-infrastructure, schedule-infrastructure, etc.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { getServerLogger } from '../logging/server-logger';
import type { TerminalSessionManager } from '@plusplusoneplusplus/coc-native';
import type { TerminalWebSocketServer } from '../terminal/index';

// ============================================================================
// Types
// ============================================================================

export interface TerminalInfrastructure {
    terminalSessionManager: TerminalSessionManager;
    terminalWsServer: TerminalWebSocketServer;
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Uses dynamic `require()` so a terminal module that fails to load (for
 * example a broken native addon) disables the feature instead of the server.
 * The try/catch falls back to `undefined`.
 *
 * @param resolvedConfig - Resolved CLI config (checked for `terminal.enabled`).
 * @param dataDir - Root data dir; terminal state is persisted under
 *                  `<dataDir>/repos/<workspaceId>/terminals/`.
 */
export function createTerminalInfrastructure(
    store: ProcessStore,
    resolvedConfig: ResolvedCLIConfig,
    dataDir?: string,
): TerminalInfrastructure | undefined {
    if (!resolvedConfig.terminal.enabled) {
        return undefined;
    }

    let TerminalWebSocketServerCtor: typeof TerminalWebSocketServer;
    try {
        // Dynamic import — if the terminal module fails to load, the require()
        // throws and we gracefully disable the terminal feature.
        const wsMod = require('../terminal/terminal-ws-server');
        TerminalWebSocketServerCtor = wsMod.TerminalWebSocketServer;
    } catch (err) {
        getServerLogger().warn(
            { err },
            '[Terminal] terminal module unavailable — terminal feature disabled',
        );
        return undefined;
    }

    const terminalWsServer = new TerminalWebSocketServerCtor(store, dataDir ? { dataDir } : undefined);
    const terminalSessionManager = terminalWsServer.getSessionManager();

    getServerLogger().info('[Terminal] web terminal enabled');
    return { terminalSessionManager, terminalWsServer };
}
