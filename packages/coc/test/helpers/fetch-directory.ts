/**
 * `createWorkspaceDirectory` for tests that fake remote servers over HTTP:
 * `fetchImpl` reaches the fakes, and the directory's calls (which go over
 * the event channel) are carried to them by {@link serverPeers}.
 */

import { createWorkspaceDirectory as createRealWorkspaceDirectory, type WorkspaceDirectory } from '../../src/server/servers/workspace-directory';
import { serverPeers } from './fetch-peers';

export type FetchDirectoryOptions = Parameters<typeof createRealWorkspaceDirectory>[0] & { fetchImpl?: typeof fetch };

export function createWorkspaceDirectory(options: FetchDirectoryOptions): WorkspaceDirectory {
    const { fetchImpl, ...rest } = options;
    return createRealWorkspaceDirectory({
        ...rest,
        peers: rest.peers ?? serverPeers(() => (rest.remoteServers?.list() ?? []) as never, fetchImpl ?? fetch),
    });
}
