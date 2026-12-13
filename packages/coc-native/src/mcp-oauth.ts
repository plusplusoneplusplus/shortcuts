/**
 * MCP server OAuth token storage: the token stores Claude Code, Codex and the
 * Copilot SDK write, read (and cleared) natively.
 *
 * Synchronous, because the provider-neutral `McpOAuthTokenStore` interface in
 * `coc-mcp-oauth` is. Formats, paths, Keychain/keyring service and account
 * names and the bytes `clear` writes are pinned to the TypeScript this
 * replaced by `rust/core/tests/mcp_oauth.rs`. There is no JavaScript fallback.
 *
 * These shapes alias `native-bindings.ts`, generated from the `#[napi]` items
 * in `rust/napi/src/mcp_oauth.rs`.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

export type NativeMcpOAuthAuthInfo = Bindings.McpOAuthAuthInfo;
export type NativeMcpOAuthCachedAuth = Bindings.McpOAuthCachedAuth;
export type NativeMcpServerHeader = Bindings.McpServerHeader;
export type NativeClaudeMcpOAuthStoreOptions = Bindings.ClaudeMcpOAuthStoreOptions;
export type NativeCodexMcpOAuthStoreOptions = Bindings.CodexMcpOAuthStoreOptions;
export type NativeClaudeMcpOAuthStore = Bindings.ClaudeMcpOAuthStore;
export type NativeCodexMcpOAuthStore = Bindings.CodexMcpOAuthStore;

/** The exact addon slice the MCP OAuth capability requires. */
export interface NativeMcpOAuthAddon {
    readOsSecret: typeof Bindings.readOsSecret;
    decodeKeychainValue: typeof Bindings.decodeKeychainValue;
    mcpServerStoreKey: typeof Bindings.mcpServerStoreKey;
    readCopilotMcpServerAuth: typeof Bindings.readCopilotMcpServerAuth;
    clearCopilotMcpServerAuth: typeof Bindings.clearCopilotMcpServerAuth;
    ClaudeMcpOAuthStore: typeof Bindings.ClaudeMcpOAuthStore;
    CodexMcpOAuthStore: typeof Bindings.CodexMcpOAuthStore;
}

const FUNCTIONS = [
    'readOsSecret',
    'decodeKeychainValue',
    'mcpServerStoreKey',
    'readCopilotMcpServerAuth',
    'clearCopilotMcpServerAuth',
] as const;

function isMcpOAuthAddon(addon: unknown): addon is NativeMcpOAuthAddon {
    const candidate = addon as NativeMcpOAuthAddon | null;
    if (!candidate) return false;
    return (
        FUNCTIONS.every(name => typeof candidate[name] === 'function') &&
        typeof candidate.ClaudeMcpOAuthStore?.prototype?.getAuthInfo === 'function' &&
        typeof candidate.CodexMcpOAuthStore?.prototype?.getAuthInfo === 'function'
    );
}

/**
 * Load the MCP OAuth storage capability.
 *
 * Throws {@link NativeAddonLoadError} for a missing, unloadable, or
 * capability-stale binary.
 */
export function loadNativeMcpOAuth(): NativeMcpOAuthAddon {
    const addon = loadNativeAddon();
    if (isMcpOAuthAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the MCP OAuth capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Whether the capability is usable, and why not. Never throws. */
export function nativeMcpOAuthStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded) return status;
    if (isMcpOAuthAddon(loadNativeAddon())) return status;
    return {
        loaded: false,
        binaryPath: status.binaryPath,
        reason: `${status.binaryPath} does not export the MCP OAuth capability`,
    };
}
