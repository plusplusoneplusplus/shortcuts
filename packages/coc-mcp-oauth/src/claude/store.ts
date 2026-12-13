import * as os from 'os';
import * as path from 'path';
import { loadNativeMcpOAuth, type NativeClaudeMcpOAuthStore } from '@plusplusoneplusplus/coc-native';
import type { McpOAuthTokenStore } from '../types';
import type { OsSecretReader } from '../os-secret';
import { nativeHeaders, toAuthInfo } from '../shared';

/** Keychain service `claude login` and MCP sign-in share on macOS. */
export const CLAUDE_KEYCHAIN_SERVICE = 'Claude Code-credentials';

export interface ClaudeMcpOAuthStoreOptions {
    /** Defaults to the current user's home directory. */
    homeDir?: string;
    /** Claude Code's config directory. Defaults to `$CLAUDE_CONFIG_DIR`, else `<home>/.claude`. */
    configDir?: string;
    /** Defaults to `process.platform`; the Keychain is consulted only on `darwin`. */
    platform?: NodeJS.Platform;
    /** Keychain account. Defaults to `$USER`, else the OS user name. */
    username?: string;
    readSecret?: OsSecretReader;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
}

/**
 * Claude Code's MCP OAuth tokens. They live under `mcpOAuth` in the same
 * credentials blob as the Claude login: the macOS Keychain item
 * `Claude Code-credentials` (suffixed `-<sha256(configDir)[:8]>` when
 * `CLAUDE_CONFIG_DIR` is set), or `<configDir>/.credentials.json` elsewhere
 * and as the macOS fallback. Keys are `<server name>|<hash>` and expiry is in
 * epoch milliseconds. Claude Code refreshes its own tokens, so this store
 * only reads them; `clear` edits the file and leaves Keychain entries alone.
 *
 * Lookups, the 10-second secret cache and file edits run in `coc-native`;
 * this wrapper resolves Node defaults (home dir, environment, path joins).
 */
export function createClaudeMcpOAuthStore(options: ClaudeMcpOAuthStoreOptions = {}): McpOAuthTokenStore {
    const env = options.env ?? process.env;
    const homeDir = options.homeDir ?? os.homedir();
    const customConfigDir = options.configDir ?? env.CLAUDE_CONFIG_DIR;
    const configDir = customConfigDir || path.join(homeDir, '.claude');
    const now = options.now ?? Date.now;
    let native: NativeClaudeMcpOAuthStore | undefined;
    const store = (): NativeClaudeMcpOAuthStore => native ??= new (loadNativeMcpOAuth().ClaudeMcpOAuthStore)({
        file: path.join(configDir, '.credentials.json'),
        customConfigDir: customConfigDir || undefined,
        platform: options.platform ?? process.platform,
        username: options.username,
        defaultUsername: options.username === undefined ? defaultUsername(env) : undefined,
    }, options.readSecret);

    return {
        provider: 'claude',
        get location() { return store().location; },
        getAuthInfo: (serverUrl, transport, server) => toAuthInfo(
            store().getAuthInfo(now(), serverUrl, transport, server?.name, nativeHeaders(server?.headers))),
        getAccessToken: (serverUrl, server) =>
            store().getAccessToken(now(), serverUrl, server?.name, nativeHeaders(server?.headers)) ?? undefined,
        clear: (serverUrl, server) => store().clear(serverUrl, server?.name),
    };
}

/** `$USER`, else the OS user name; Rust falls back to a placeholder for anything unusual. */
function defaultUsername(env: NodeJS.ProcessEnv): string | undefined {
    try { return env.USER || os.userInfo().username; } catch { return undefined; }
}
