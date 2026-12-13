/**
 * Read-only inspector for the Copilot SDK's MCP OAuth token cache at
 * `~/.copilot/mcp-oauth-config/`.
 *
 * The SDK (and our PKCE helper in `coc-connector/src/teams/auth.ts`) writes two files per
 * server, keyed by a hash:
 *   - `<hash>.json`         metadata: { serverUrl, authorizationServerUrl, clientId, ... }
 *   - `<hash>.tokens.json`  tokens:   { accessToken, expiresAt, scope, refreshToken? }
 *
 * This module never writes tokens — it reports whether a token exists for a
 * given MCP server URL and whether it is still valid, and deletes a server's
 * files to force a fresh sign-in. The MCP servers panel uses it to render the
 * green/yellow/red status dot, and the "Authenticate" flow uses it to wait
 * for completion. The reads and deletes run in `coc-native`.
 *
 * `serverUrl` comparison is exact; trailing slashes are not normalised.
 * Tokens are keyed by the URL the SDK saw, so callers must pass the same
 * string they configured for the server. A token within 60 seconds of
 * `expiresAt` (seconds) is reported as expired.
 */

import * as os from 'os';
import * as path from 'path';
import { loadNativeMcpOAuth } from '@plusplusoneplusplus/coc-native';
import type { McpServerAuthInfo } from '../types';
import { toAuthInfo } from '../shared';

/** Default cache directory: `~/.copilot/mcp-oauth-config/`. */
export function getMcpOauthCacheDir(homeDir?: string): string {
    return path.join(homeDir ?? os.homedir(), '.copilot', 'mcp-oauth-config');
}

/**
 * Read auth status for a single remote MCP server URL.
 *
 * `serverType` lets stdio servers short-circuit to `not-required` without
 * touching the filesystem. Pass `undefined` to force a lookup.
 */
export function readMcpServerAuthInfo(
    serverUrl: string | undefined,
    serverType?: string,
    homeDir?: string,
): McpServerAuthInfo {
    return toAuthInfo(loadNativeMcpOAuth().readCopilotMcpServerAuth(
        getMcpOauthCacheDir(homeDir), Date.now(), serverUrl, serverType).info);
}

/**
 * Return the cached access token for a remote MCP server URL when it is still
 * valid (same expiry skew as {@link readMcpServerAuthInfo}), else `undefined`.
 * Never refreshes and never writes the cache.
 */
export function readMcpServerAccessToken(serverUrl: string, homeDir?: string): string | undefined {
    return loadNativeMcpOAuth().readCopilotMcpServerAuth(
        getMcpOauthCacheDir(homeDir), Date.now(), serverUrl, undefined).accessToken ?? undefined;
}

/**
 * Delete the cached tokens for a server URL. Returns `true` when files were
 * removed. Used to force a fresh OAuth flow ("Re-authenticate" in the UI).
 */
export function clearMcpServerAuth(serverUrl: string, homeDir?: string): boolean {
    return loadNativeMcpOAuth().clearCopilotMcpServerAuth(getMcpOauthCacheDir(homeDir), serverUrl);
}
