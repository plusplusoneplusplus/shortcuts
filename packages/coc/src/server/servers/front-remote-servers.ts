/**
 * The remote servers, which `coc-server` has: the records, the `ssh` and
 * `devtunnel` connections and the health probes are there
 * (`rust/server/src/remote_servers.rs` in coc-native). The list is read
 * synchronously in many places here, so `coc-server` sends it whole after each
 * change, and before it answers the call that made the change. A Node server
 * without `coc-server` has none.
 */
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';

import type { FrontRegistration } from '../front-events';
import { getServerLogger } from '../logging/server-logger';
import type { RemoteServer, RemoteServerHealth, RemoteServerRuntime, RemoteServerWithRuntime } from './remote-server-types';

export type RemoteServerTopologyAction = 'added' | 'updated' | 'removed' | 'connection';

type Answer<T> = { value: T } | { error: { kind: 'invalid' | 'not_found' | 'unavailable' | 'failed'; message: string } };

/** Reaching a remote takes an SSH sign-in, its health and a retry of both. */
const CALL_TIMEOUT_MS = 2 * 60_000;

/** Between two lists that ask for probes. `coc-server` decides which are due, so a server that went away shows soon. */
const ASK_EVERY_MS = 1_000;

export class FrontRemoteServers {
    private servers: RemoteServerWithRuntime[] = [];
    private askedAt = 0;

    constructor(private readonly channel: Pick<InternalChannelClient, 'call' | 'configured'> = internalChannel()) {}

    /** Has `coc-server` read the records and start the connections, once the chat database is open. */
    async open(): Promise<void> {
        if (this.channel.configured) {this.servers = (await this.call<RemoteServerWithRuntime[]>('open'))!;}
    }

    /** `coc-server` sent the list. */
    received(servers: string): void {
        this.servers = JSON.parse(servers);
    }

    /** The servers as they are known now; has them checked in the background. */
    list(): RemoteServerWithRuntime[] {
        const now = Date.now();
        if (this.channel.configured && now - this.askedAt >= ASK_EVERY_MS) {
            this.askedAt = now;
            // Starts probes there; what they find comes as an event.
            this.call('list').catch(error => {
                getServerLogger().warn({ error: (error as Error).message }, 'coc-server did not check the remote servers');
            });
        }
        return [...this.servers];
    }

    getServer(id: string): RemoteServer | undefined {
        return this.servers.find(server => server.id === id);
    }

    reconnect(id: string): Promise<RemoteServerRuntime | undefined> {
        return this.call('reconnect', { id });
    }

    healthById(id: string): Promise<RemoteServerHealth | undefined> {
        return this.call('health', { id });
    }

    /** `undefined` for a server that is not saved. */
    private async call<T>(op: string, body: object = {}): Promise<T | undefined> {
        const answer = await this.channel.call<Answer<T>>('remote_servers', op, body, CALL_TIMEOUT_MS);
        if (!('error' in answer)) {return answer.value;}
        const { kind, message } = answer.error;
        if (kind === 'not_found') {return undefined;}
        throw new Error(message);
    }
}

/** What `coc-server`'s remote servers tell this server. */
export function remoteServersFrontRegistration({ remoteServers, onRemoteServerChanged }: {
    remoteServers: FrontRemoteServers;
    onRemoteServerChanged: (serverId: string, action: RemoteServerTopologyAction) => void;
}): FrontRegistration {
    return {
        events: {
            /** The list, as JSON text, after a change the pages need not know about. */
            'remote-servers-listed': { fields: ['servers'], handle: ({ servers }) => remoteServers.received(servers) },
            'remote-servers-changed': {
                fields: ['servers', 'serverId', 'action'],
                handle: ({ servers, serverId, action }) => {
                    remoteServers.received(servers);
                    onRemoteServerChanged(serverId, action as RemoteServerTopologyAction);
                },
            },
        },
    };
}
