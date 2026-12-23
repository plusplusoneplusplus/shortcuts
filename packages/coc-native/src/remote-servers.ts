/**
 * The remote CoC servers this machine knows, natively
 * (`rust/core/src/remote_servers`): the saved list, this server's identity,
 * what is known about each connection, the repos and chats they list, their
 * sandbox capacity, and the actions agents run on them.
 *
 * The caller keeps the network, the connectors' child processes and the
 * timers; it passes what a remote answered and applies the result.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { observed } from './observe';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

/** The slice of the addon this capability needs. */
export interface NativeRemoteServersAddon {
    remoteServersRun: typeof Bindings.remoteServersRun;
    serverIdentity: typeof Bindings.serverIdentity;
    shortHostName: typeof Bindings.shortHostName;
    NativeRemoteServerStore: typeof Bindings.NativeRemoteServerStore;
    NativeRemoteServerRuntime: typeof Bindings.NativeRemoteServerRuntime;
}

const ADDON_EXPORTS: readonly (keyof NativeRemoteServersAddon)[] = [
    'remoteServersRun',
    'serverIdentity',
    'shortHostName',
    'NativeRemoteServerStore',
    'NativeRemoteServerRuntime',
];

let cached: NativeRemoteServersAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeRemoteServers(): NativeRemoteServersAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && ADDON_EXPORTS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeRemoteServersAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the remote servers capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** API messages carry 64-bit fields as `bigint`; sizes and times fit a number. */
const encode = (value: unknown): string =>
    JSON.stringify(value ?? null, (_, field: unknown) => (typeof field === 'bigint' ? Number(field) : field));

/**
 * Runs one stateless operation (see `remote_servers::run`); `undefined` when it
 * answers nothing. Throws an Error with the message to show for a refused
 * request.
 */
export function runRemoteServerOp<T>(op: { op: string } & Record<string, unknown>): T {
    return (JSON.parse(loadNativeRemoteServers().remoteServersRun(encode(op))) ?? undefined) as T;
}

/** This installation's identity, made the first time: shared by all workspaces, whatever the transport. */
export function getOrCreateServerIdentity(dataDir: string): string {
    return loadNativeRemoteServers().serverIdentity(dataDir);
}

/**
 * A host name for display, without the suffix the OS adds (`.local`, `.lan`...).
 * Colors derive from the full name, so they stay the same.
 */
export function shortenHostname(hostname: string): string {
    return loadNativeRemoteServers().shortHostName(hostname);
}

// ---------------------------------------------------------------- addressing

/** The dashboard's id for a remote repo: `remote:<serverId>:<workspaceId>`. */
export function buildRemoteCloneKey(serverId: string, workspaceId: string): string {
    return runRemoteServerOp({ op: 'buildCloneKey', serverId, workspaceId });
}

export function parseRemoteCloneKey(value: string | undefined): { serverId: string; workspaceId: string } | null {
    if (!value) return null;
    return runRemoteServerOp<{ serverId: string; workspaceId: string } | undefined>({ op: 'parseCloneKey', value }) ?? null;
}

/** Dashboard link to a chat; a remote chat is opened through its clone key. */
export function buildChatOpenLink(workspaceSelectionId: string, processId: string): string {
    return runRemoteServerOp({ op: 'chatLink', workspaceId: workspaceSelectionId, id: processId });
}

/** The stable Ralph session view, valid across every iteration of the session. */
export function buildRalphSessionOpenLink(workspaceSelectionId: string, sessionId: string): string {
    return runRemoteServerOp({ op: 'chatLink', workspaceId: workspaceSelectionId, id: sessionId, ralph: true });
}

// ---------------------------------------------------------------- saved servers

/** The saved remote servers. `T` is a server record. */
export class RemoteServerRecords<T extends { id: string }> {
    private readonly native: Bindings.NativeRemoteServerStore;

    constructor(database: NativeDatabase) {
        this.native = observed(
            new (loadNativeRemoteServers().NativeRemoteServerStore)(nativeDatabaseHandle(database)), 'remoteServerStore');
    }

    /** Every saved server, oldest first. */
    list(): T[] {
        return JSON.parse(withSqliteError(() => this.native.list())) as T[];
    }

    create(input: unknown, id: string, now: number): T {
        return JSON.parse(withSqliteError(() => this.native.create(encode(input), id, now))) as T;
    }

    /** The checked fields of a new server, without saving it. */
    validateCreate<I>(input: unknown): I {
        return JSON.parse(this.native.validateCreate(encode(input))) as I;
    }

    update(id: string, patch: unknown, now: number): T {
        return JSON.parse(withSqliteError(() => this.native.update(id, encode(patch), now))) as T;
    }

    /** Keeps the identity seen through an SSH server's own forward; answers whether anything was written. */
    rememberIdentity(server: T, identity: string, now: number): boolean {
        return withSqliteError(() => this.native.rememberIdentity(encode(server), identity, now));
    }

    /** Keeps the identity a server last answered with (unless its address changed); answers whether anything was written. */
    rememberKnownIdentity(server: T, identity: string, now: number): boolean {
        return withSqliteError(() => this.native.rememberKnownIdentity(encode(server), identity, now));
    }

    remove(id: string): T | undefined {
        const removed = withSqliteError(() => this.native.remove(id));
        return removed ? JSON.parse(removed) as T : undefined;
    }

    /** Fills in missing SSH identities from stored thread results; answers whether anything was written. */
    recoverIdentities(now: number): boolean {
        return withSqliteError(() => this.native.recoverIdentities(now));
    }
}

// ---------------------------------------------------------------- connection state

export type RemoteServerConnections = Bindings.NativeRemoteServerRuntime;

/** What is known about each remote server's connection: health answers, probes and stale tunnels. */
export function createRemoteServerConnections(): RemoteServerConnections {
    return observed(new (loadNativeRemoteServers().NativeRemoteServerRuntime)(), 'remoteServerRuntime');
}
