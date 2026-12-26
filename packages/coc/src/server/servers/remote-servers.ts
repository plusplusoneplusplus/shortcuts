import type { DevTunnelConnector } from './devtunnel-connector';
import { RemoteServerRuntimeService, type RemoteServerRuntimeApi } from './remote-server-runtime-service';
import type { RemoteServerStore } from './remote-server-store';
import type { SshConnector } from './ssh-connector';

export type RemoteServerTopologyAction = 'added' | 'updated' | 'removed' | 'connection';

export interface CreateRemoteServersOptions {
    store: RemoteServerStore;
    connector: DevTunnelConnector;
    sshConnector?: SshConnector;
    getLocalBaseUrl?: () => string | undefined;
    requestTimeoutMs?: number;
    onTopologyChanged?: (serverId: string, action: RemoteServerTopologyAction) => void;
}

/** The connections to other CoC servers while this server keeps them. */
export function createRemoteServers({ onTopologyChanged, ...options }: CreateRemoteServersOptions): RemoteServerRuntimeApi {
    return new RemoteServerRuntimeService({ ...options, onRuntimeObserved: serverId => onTopologyChanged?.(serverId, 'connection') });
}
