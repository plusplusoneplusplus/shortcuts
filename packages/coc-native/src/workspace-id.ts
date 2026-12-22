/**
 * Machine-scoped physical workspace IDs, computed in Rust
 * (`rust/core/src/workspace_id.rs`).
 *
 * Physical repository workspaces are identified by BOTH the machine they live
 * on (the raw OS hostname) and their normalized root path, so the same
 * repository at the same path on two machines gets two IDs. Add Repo, Add
 * Folder, Clone Repo and server-side registration must all use
 * {@link computeWorkspaceId} so the scheme cannot drift. Virtual workspaces
 * (My Work, My Life, Global) keep their fixed IDs and never pass through it.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type NativeWorkspaceIdAddon = Pick<typeof Bindings, 'computeWorkspaceId'>;

function loadNativeWorkspaceId(): NativeWorkspaceIdAddon {
    const addon = loadNativeAddon() as Partial<NativeWorkspaceIdAddon> | null;
    if (typeof addon?.computeWorkspaceId === 'function') return addon as NativeWorkspaceIdAddon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the workspace id capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/**
 * `ws-v2-<hash>`: the first 24 hex digits of sha256 over
 * `<trimmed hostname or 'unknown-host'><NUL><resolved root, no trailing separator>`,
 * with this platform's `path.resolve` rules.
 *
 * @param rawHostname Raw OS hostname (e.g. `os.hostname()`).
 * @param rootPath Absolute repository root path.
 */
export function computeWorkspaceId(rawHostname: string | null | undefined, rootPath: string): string {
    return loadNativeWorkspaceId().computeWorkspaceId(rawHostname, rootPath);
}
