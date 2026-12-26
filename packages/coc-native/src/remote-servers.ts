/**
 * The remote CoC servers this machine knows, natively
 * (`rust/core/src/remote_servers`): this server's identity, the repos and
 * chats they list, their sandbox capacity, and the actions agents run on them.
 *
 * The caller passes what a remote answered and applies the result.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeRemoteServersAddon {
    remoteServersRun: typeof Bindings.remoteServersRun;
    serverIdentity: typeof Bindings.serverIdentity;
    shortHostName: typeof Bindings.shortHostName;
}

const ADDON_EXPORTS: readonly (keyof NativeRemoteServersAddon)[] = [
    'remoteServersRun',
    'serverIdentity',
    'shortHostName',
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
