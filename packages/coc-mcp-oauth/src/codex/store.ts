import * as os from 'os';
import * as path from 'path';
import { loadNativeMcpOAuth, type NativeCodexMcpOAuthStore } from '@plusplusoneplusplus/coc-native';
import type { McpOAuthTokenStore } from '../types';
import type { OsSecretReader } from '../os-secret';
import { toAuthInfo } from '../shared';

/** Keyring service Codex writes MCP OAuth tokens under. */
export const CODEX_KEYRING_SERVICE = 'Codex MCP Credentials';

export interface CodexMcpOAuthStoreOptions {
    /** Defaults to the current user's home directory. */
    homeDir?: string;
    /** Defaults to `$CODEX_HOME`, else `<home>/.codex`. */
    codexHome?: string;
    /** Defaults to `process.platform`. The keyring is read on macOS and Linux. */
    platform?: NodeJS.Platform;
    readSecret?: OsSecretReader;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
}

/**
 * Codex's MCP OAuth tokens. `mcp_oauth_credentials_store` (default `auto`)
 * picks the OS keyring (service `Codex MCP Credentials`, account
 * `<server name>|<hash>`) and falls back to `$CODEX_HOME/.credentials.json`
 * when no keyring is available. Expiry is in epoch milliseconds. On Windows
 * Codex keeps keyring-mode tokens in an encrypted secrets file this store
 * does not read; file mode works everywhere. Codex refreshes its own tokens,
 * so this store only reads them; `clear` edits the file only.
 *
 * Lookups, the 10-second secret cache and file edits run in `coc-native`.
 */
export function createCodexMcpOAuthStore(options: CodexMcpOAuthStoreOptions = {}): McpOAuthTokenStore {
    const env = options.env ?? process.env;
    const codexHome = options.codexHome ?? (env.CODEX_HOME || path.join(options.homeDir ?? os.homedir(), '.codex'));
    const now = options.now ?? Date.now;
    let native: NativeCodexMcpOAuthStore | undefined;
    const store = (): NativeCodexMcpOAuthStore => native ??= new (loadNativeMcpOAuth().CodexMcpOAuthStore)({
        file: path.join(codexHome, '.credentials.json'),
        platform: options.platform ?? process.platform,
    }, options.readSecret);

    return {
        provider: 'codex',
        get location() { return store().location; },
        getAuthInfo: (serverUrl, transport, server) =>
            toAuthInfo(store().getAuthInfo(now(), serverUrl, transport, server?.name)),
        getAccessToken: (serverUrl, server) => store().getAccessToken(now(), serverUrl, server?.name) ?? undefined,
        clear: (serverUrl, server) => store().clear(serverUrl, server?.name),
    };
}
