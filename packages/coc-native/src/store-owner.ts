/**
 * Store owners: which process opens each store, the Node server (`node`, the
 * default for every store) or the Rust front `coc-server` (`server`). Set per
 * store with `COC_STORE_OWNER_<ID>=node|server` and read once per process by
 * `rust/base/src/store_owner.rs`; `coc-server`'s Node child inherits its
 * environment, so both read the same owners. `coc-server` sets the switches that
 * are on by default there first (`rust/server/src/owner_defaults.rs`).
 *
 * A store owned by `server` must not be opened in Node: its constructor throws
 * (see {@link assertNodeMayOpenStore}) and callers reach it through the
 * internal channel (`internal-channel.ts`), never through a local fallback.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The stores that have an owner switch. */
export type StoreId = 'comments' | 'schedules' | 'accounts' | 'teams_chats' | 'account_chats' | 'teams_connection' | 'whatsapp' | 'pairings' | 'phone_ports' | 'web_pages' | 'voice' | 'sandboxes' | 'terminals' | 'language_servers' | 'page_sockets' | 'server_browser' | 'canvas_extensions' | 'mcp_client' | 'mcp_sign_ins' | 'tool_scripts' | 'agent_catalog' | 'chat_skills' | 'remote_servers' | 'agent_tools' | 'logs' | 'sqlite' | 'git_ops' | 'git_status' | 'settings' | 'queue' | 'chat_timers' | 'chat_delivery' | 'pr_watches' | 'schedule_runs' | 'projects' | 'peer_channel' | 'project_replies' | 'messaging' | 'dreams' | 'notes_sync' | 'running_work' | 'turn_after';
/** The process that opens a store. */
export type StoreOwner = 'node' | 'server';

export const STORE_IDS: readonly StoreId[] = ['comments', 'schedules', 'accounts', 'teams_chats', 'account_chats', 'teams_connection', 'whatsapp', 'pairings', 'phone_ports', 'web_pages', 'voice', 'sandboxes', 'terminals', 'language_servers', 'page_sockets', 'server_browser', 'canvas_extensions', 'mcp_client', 'mcp_sign_ins', 'tool_scripts', 'agent_catalog', 'chat_skills', 'remote_servers', 'agent_tools', 'logs', 'sqlite', 'git_ops', 'git_status', 'settings', 'queue', 'chat_timers', 'chat_delivery', 'pr_watches', 'schedule_runs', 'projects', 'peer_channel', 'project_replies', 'messaging', 'dreams', 'notes_sync', 'running_work', 'turn_after'];

interface NativeStoreOwnerAddon {
    storeOwners: typeof Bindings.storeOwners;
    assertNodeMayOpenStore: typeof Bindings.assertNodeMayOpenStore;
}

function loadNativeStoreOwner(): NativeStoreOwnerAddon {
    const addon = loadNativeAddon() as unknown as Partial<NativeStoreOwnerAddon> | null;
    if (typeof addon?.storeOwners === 'function' && typeof addon.assertNodeMayOpenStore === 'function') {
        return addon as NativeStoreOwnerAddon;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export store owners.\n` +
        'Rebuild it with `npm run build:native:core -w packages/coc-native`.',
    );
}

/** Every store's owner. Throws on a `COC_STORE_OWNER_*` value other than `node` or `server`. */
export function storeOwners(): Record<StoreId, StoreOwner> {
    const owners = {} as Record<StoreId, StoreOwner>;
    for (const { id, owner } of loadNativeStoreOwner().storeOwners()) {
        owners[id as StoreId] = owner as StoreOwner;
    }
    return owners;
}

/** The process that opens store `id`. */
export function storeOwner(id: StoreId): StoreOwner {
    return storeOwners()[id];
}

/** Throw unless this Node process may open store `id` itself (its owner is `node`). */
export function assertNodeMayOpenStore(id: StoreId): void {
    loadNativeStoreOwner().assertNodeMayOpenStore(id);
}
