/**
 * The remote servers when `coc-server` owns them
 * (`COC_STORE_OWNER_REMOTE_SERVERS=server`): the records, the `ssh` and
 * `devtunnel` connections and the health probes are there
 * (`rust/server/src/remote_servers.rs` in coc-native). The list is read
 * synchronously in many places here, so `coc-server` sends it whole after each
 * change, and before it answers the call that made the change.
 */
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';

import type { FrontRegistration } from '../front-events';
import { getServerLogger } from '../logging/server-logger';
import { RemoteServerActionError, type RemoteServerRestartOutcome, type RemoteServerRuntimeApi } from './remote-server-runtime-service';
import type { RemoteServer, RemoteServerHealth, RemoteServerRuntime, RemoteServerWithRuntime } from './remote-server-types';
import type { RemoteServerTopologyAction } from './remote-servers';

type Refusal = 'invalid' | 'not_found' | 'unavailable' | 'failed';
type Answer<T> = { value: T } | { error: { kind: Refusal; message: string } };

const STATUS: Record<Exclude<Refusal, 'not_found'>, number> = { invalid: 400, unavailable: 502, failed: 500 };

/** Reaching a remote takes an SSH sign-in, its health and a retry of both. */
const CALL_TIMEOUT_MS = 2 * 60_000;

/** Between two lists that ask for probes. `coc-server` decides which are due, so a server that went away shows soon. */
const ASK_EVERY_MS = 1_000;

export class FrontRemoteServers implements RemoteServerRuntimeApi {
    private servers: RemoteServerWithRuntime[] = [];
    private askedAt = 0;

    constructor(private readonly channel: Pick<InternalChannelClient, 'call'> = internalChannel()) {}

    /** Has `coc-server` read the records and start the connections, once the chat database is open. */
    async open(): Promise<void> {
        this.servers = (await this.call<RemoteServerWithRuntime[]>('open'))!;
    }

    /** `coc-server` sent the list. */
    received(servers: string): void {
        this.servers = JSON.parse(servers);
    }

    list(): RemoteServerWithRuntime[] {
        const now = Date.now();
        if (now - this.askedAt >= ASK_EVERY_MS) {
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

    async create(input: unknown): Promise<RemoteServerWithRuntime> {
        return (await this.call<RemoteServerWithRuntime>('create', { input }))!;
    }

    update(id: string, input: unknown): Promise<RemoteServerWithRuntime | undefined> {
        return this.call('update', { id, input });
    }

    async remove(id: string): Promise<boolean> {
        return await this.call<null>('remove', { id }) !== undefined;
    }

    async test(input: unknown): Promise<RemoteServerHealth> {
        return (await this.call<RemoteServerHealth>('test', { input }))!;
    }

    reconnect(id: string): Promise<RemoteServerRuntime | undefined> {
        return this.call('reconnect', { id });
    }

    async restart(id: string): Promise<RemoteServerRestartOutcome | undefined> {
        const server = await this.call<RemoteServerWithRuntime>('restart', { id });
        return server && { server, result: { ok: true } };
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
        throw new RemoteServerActionError(STATUS[kind], message);
    }
}

/** What `coc-server`'s remote servers tell this server; nothing while Node owns them. */
export function remoteServersFrontRegistration({ remoteServers, onRemoteServerChanged }: {
    remoteServers: FrontRemoteServers | undefined;
    onRemoteServerChanged: (serverId: string, action: RemoteServerTopologyAction) => void;
}): FrontRegistration {
    return {
        events: {
            /** The list, as JSON text, after a change the pages need not know about. */
            'remote-servers-listed': { fields: ['servers'], handle: ({ servers }) => remoteServers?.received(servers) },
            'remote-servers-changed': {
                fields: ['servers', 'serverId', 'action'],
                handle: ({ servers, serverId, action }) => {
                    remoteServers?.received(servers);
                    onRemoteServerChanged(serverId, action as RemoteServerTopologyAction);
                },
            },
        },
    };
}
