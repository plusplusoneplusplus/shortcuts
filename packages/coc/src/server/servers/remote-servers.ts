import { createCommitTransfer, type CommitTransfer } from './commit-transfer';
import type { DevTunnelConnector } from './devtunnel-connector';
import { RemoteServerRuntimeService, type RemoteServerRuntimeApi } from './remote-server-runtime-service';
import type { RemoteServerCreateInput } from './remote-server-types';
import type { RemoteServerStore } from './remote-server-store';
import type { SshConnector } from './ssh-connector';
import type { FrontRemoteServers } from './front-remote-servers';

export type RemoteServerTopologyAction = 'added' | 'updated' | 'removed' | 'connection';

export interface CreateRemoteServersOptions {
    store: RemoteServerStore;
    connector: DevTunnelConnector;
    sshConnector?: SshConnector;
    getLocalBaseUrl?: () => string | undefined;
    requestTimeoutMs?: number;
    onTopologyChanged?: (serverId: string, action: RemoteServerTopologyAction) => void;
}

/** The remote server registry behind ServerService: runtime, commit transfer and change broadcasts. */
export interface RemoteServers {
    runtime: RemoteServerRuntimeApi;
    transfer: CommitTransfer;
    changed: (serverId: string, action: RemoteServerTopologyAction) => void;
}

export function createRemoteServers(options: CreateRemoteServersOptions): RemoteServers {
    const changed = (serverId: string, action: RemoteServerTopologyAction) => options.onTopologyChanged?.(serverId, action);
    const runtime = new RemoteServerRuntimeService({
        store: options.store,
        connector: options.connector,
        sshConnector: options.sshConnector,
        getLocalBaseUrl: options.getLocalBaseUrl,
        requestTimeoutMs: options.requestTimeoutMs,
        onRuntimeObserved: serverId => changed(serverId, 'connection'),
    });
    const transfer = createCommitTransfer({
        runtime,
        getLocalBaseUrl: options.getLocalBaseUrl,
        requestTimeoutMs: options.requestTimeoutMs,
    });
    return { runtime, transfer, changed };
}

/** {@link createRemoteServers} for the ones `coc-server` owns, which reports each change itself. */
export function frontOwnedRemoteServers(runtime: FrontRemoteServers, options: Pick<CreateRemoteServersOptions, 'getLocalBaseUrl' | 'requestTimeoutMs'>): RemoteServers {
    return { runtime, transfer: createCommitTransfer({ runtime, ...options }), changed: () => {} };
}

export type { RemoteServerCreateInput };
