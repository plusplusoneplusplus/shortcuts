import { randomUUID } from 'crypto';
import { RemoteServerRecords, type NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { noteDocumentsWritten } from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../logging/server-logger';
import type { RemoteServer, RemoteServerCreateInput, SshRemoteServer } from './remote-server-types';

/**
 * Saved remote servers. Machine-global records in the `remote-servers`
 * collection of the SQLite `documents` table, listed oldest first. The records,
 * their checks and the recovery of older SSH identities are native.
 */
export class RemoteServerStore {
    private readonly records: RemoteServerRecords<RemoteServer>;
    private cached: RemoteServer[] | undefined;

    constructor(db: NativeDatabase) {
        this.records = new RemoteServerRecords<RemoteServer>(db);
        try {
            if (this.records.recoverIdentities(Date.now())) this.written();
        } catch (error) {
            getServerLogger().warn({ error }, 'Could not recover legacy SSH server identities');
        }
    }

    /**
     * Every registered server, oldest first. Kept in memory: this store is the
     * only writer, and the list is read on hot paths (each remote list, each
     * sandbox thread lookup), where a synchronous SQLite read can wait behind
     * the busy writer.
     */
    list(): RemoteServer[] {
        this.cached ??= this.records.list();
        return [...this.cached];
    }

    get(id: string): RemoteServer | undefined {
        return this.list().find(server => server.id === id);
    }

    create(value: unknown): RemoteServer {
        const server = this.records.create(value, randomUUID(), Date.now());
        this.written();
        return server;
    }

    validateCreate(value: unknown): RemoteServerCreateInput {
        return this.records.validateCreate(value);
    }

    update(id: string, value: unknown): RemoteServer {
        const next = this.records.update(id, value, Date.now());
        this.written();
        return next;
    }

    rememberSshIdentity(server: SshRemoteServer, identity: string): void {
        if (this.records.rememberIdentity(server, identity, Date.now())) this.written();
    }

    /** Saves the identity a server answered with, so it is known while the server is offline, also after a restart. */
    rememberKnownIdentity(server: RemoteServer, identity: string): void {
        if (this.records.rememberKnownIdentity(server, identity, Date.now())) this.written();
    }

    remove(id: string): RemoteServer | undefined {
        const removed = this.records.remove(id);
        this.written();
        return removed;
    }

    private written(): void {
        this.cached = undefined;
        noteDocumentsWritten();
    }
}
