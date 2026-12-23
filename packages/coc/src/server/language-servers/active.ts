/**
 * Process-wide handle on the running language-server host.
 *
 * The host is constructed during server composition, long after the route
 * table is built, and only a couple of call sites outside the WebSocket bridge
 * need it. Every accessor is a no-op when nothing is registered, so tests and
 * embedders that never build the infrastructure still work.
 */

import type { LanguageServerSessionState } from '@plusplusoneplusplus/coc-native';

/** What the rest of the server needs of the host, wherever it runs. */
export interface ActiveLanguageServerHost {
    listStates(workspaceId: string): Promise<LanguageServerSessionState[]>;
    retry(workspaceId: string, sessionId: string): Promise<boolean>;
    configChanged(workspaceId: string): Promise<void>;
    disposeWorkspace(workspaceId: string): Promise<void>;
}

let activeHost: ActiveLanguageServerHost | undefined;

/**
 * Publishes the host for this process and returns an unregister function,
 * which cannot clear a newer host that has already taken its place.
 */
export function setActiveLanguageServerHost(host: ActiveLanguageServerHost): () => void {
    activeHost = host;
    return () => {
        if (activeHost === host) {
            activeHost = undefined;
        }
    };
}

/** The running host, or undefined when language support is not composed. */
export function getActiveLanguageServerHost(): ActiveLanguageServerHost | undefined {
    return activeHost;
}

/**
 * Stops every language server belonging to a workspace. Called when a
 * workspace is removed so its processes do not outlive it.
 */
export async function disposeLanguageServersForWorkspace(workspaceId: string): Promise<void> {
    await activeHost?.disposeWorkspace(workspaceId);
}
