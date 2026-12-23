/**
 * Turn owners: which process runs each agent provider's chat turns, the Node
 * server (`node`, the default) or the Rust front `coc-server` (`server`). Set
 * per provider with `COC_TURN_OWNER_<PROVIDER>=node|server` and read once per
 * process by `rust/base/src/turn_owner.rs`; `coc-server`'s Node child inherits
 * its environment, so both read the same owners. A Codex turn owned by
 * `server` runs through {@link RemoteCodexClient} (`codex-remote-client.ts`),
 * an ACP one through {@link RemoteAcpTurn} (`acp-remote-turn.ts`),
 * never in this process. A Claude turn owned by `server` runs through
 * {@link RemoteClaudeQuery} (`claude-remote-query.ts`) and a Copilot CLI
 * through {@link RemoteCopilotCliConnection} (`copilot-remote-cli.ts`).
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { StoreOwner } from './store-owner';

/** The providers whose turns have an owner switch. */
export type TurnProvider = 'acp' | 'claude' | 'codex' | 'copilot';

export const TURN_PROVIDERS: readonly TurnProvider[] = ['acp', 'claude', 'codex', 'copilot'];

interface NativeTurnOwnerAddon {
    turnOwners: typeof Bindings.turnOwners;
}

function loadNativeTurnOwner(): NativeTurnOwnerAddon {
    const addon = loadNativeAddon() as unknown as Partial<NativeTurnOwnerAddon> | null;
    if (typeof addon?.turnOwners === 'function') {
        return addon as NativeTurnOwnerAddon;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export turn owners.\n` +
        'Rebuild it with `npm run build:native:core -w packages/coc-native`.',
    );
}

/** Every provider's turn owner. Throws on a bad `COC_TURN_OWNER_*` variable. */
export function turnOwners(): Record<TurnProvider, StoreOwner> {
    const owners = {} as Record<TurnProvider, StoreOwner>;
    for (const { provider, owner } of loadNativeTurnOwner().turnOwners()) {
        owners[provider as TurnProvider] = owner as StoreOwner;
    }
    return owners;
}

/** The process that runs `provider`'s turns. */
export function turnOwner(provider: TurnProvider): StoreOwner {
    return turnOwners()[provider];
}
