/**
 * Creates the native language-server host and its WebSocket endpoint, and
 * publishes the host for the rest of the server.
 *
 * No language server starts until a browser attaches a document that a
 * definition claims. Follows the same factory pattern as
 * terminal-infrastructure.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { LanguageServerHost, type LanguageServerHostOptions } from '@plusplusoneplusplus/coc-native';
import { LanguageServerWebSocketServer } from '../language-servers/ws-bridge';
import { setActiveLanguageServerHost } from '../language-servers/active';
import { getServerLogger } from '../logging/server-logger';

export interface LanguageServerInfrastructure {
    host: LanguageServerHost;
    languageServerWsServer: LanguageServerWebSocketServer;
    /** Drops every socket, then every process. */
    dispose(): Promise<void>;
}

export type LanguageServerInfrastructureOptions =
    Pick<LanguageServerHostOptions, 'maxSessions' | 'maxSessionsPerWorkspace' | 'idleTimeoutMs'>;

/**
 * @param store   - Supplies the workspace list the endpoint validates against.
 * @param dataDir - Resolved CoC data dir; per-workspace language-server
 *                  configuration lives under `<dataDir>/repos/<workspaceId>/`.
 */
export function createLanguageServerInfrastructure(
    store: ProcessStore,
    dataDir: string,
    options: LanguageServerInfrastructureOptions = {},
): LanguageServerInfrastructure {
    const host = new LanguageServerHost({
        ...options,
        dataDir,
        onWarning: (message) => { getServerLogger().warn(`[LanguageServer] ${message}`); },
    });
    const languageServerWsServer = new LanguageServerWebSocketServer(store, host);
    const unregister = setActiveLanguageServerHost(host);

    return {
        host,
        languageServerWsServer,
        dispose: async () => {
            // Sockets first: a client that loses its transport stops issuing
            // requests into sessions that are about to go away.
            languageServerWsServer.closeAll();
            unregister();
            await host.dispose();
        },
    };
}
