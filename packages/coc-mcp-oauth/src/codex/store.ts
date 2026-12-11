import * as os from 'os';
import * as path from 'path';
import type { McpOAuthTokenStore, McpServerRef } from '../types';
import { readOsSecret, type OsSecretReader } from '../os-secret';
import { cachedSecretReader } from '../secret-cache';
import {
    authInfoFromToken, isRemoteTransport, mcpServerStoreKey, pickBest, readJsonObject, writeJsonObject,
} from '../shared';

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

/** `$CODEX_HOME/.credentials.json` entry (file mode and the auto-mode fallback). */
interface CodexFileEntry {
    server_name?: string;
    server_url?: string;
    access_token?: string;
    refresh_token?: string;
    expires_at?: number;
}

/** Keyring value: Codex's serialized `StoredOAuthTokens`. */
interface CodexKeyringEntry {
    server_name?: string;
    url?: string;
    token_response?: { access_token?: string; refresh_token?: string };
    expires_at?: number;
}

/**
 * Codex's MCP OAuth tokens. `mcp_oauth_credentials_store` (default `auto`)
 * picks the OS keyring (service `Codex MCP Credentials`, account
 * `<server name>|<hash>`) and falls back to `$CODEX_HOME/.credentials.json`
 * when no keyring is available. Expiry is in epoch milliseconds. On Windows
 * Codex keeps keyring-mode tokens in an encrypted secrets file this store
 * does not read; file mode works everywhere. Codex refreshes its own tokens,
 * so this store only reads them; `clear` edits the file only.
 */
export function createCodexMcpOAuthStore(options: CodexMcpOAuthStoreOptions = {}): McpOAuthTokenStore {
    const env = options.env ?? process.env;
    const codexHome = options.codexHome ?? (env.CODEX_HOME || path.join(options.homeDir ?? os.homedir(), '.codex'));
    const file = path.join(codexHome, '.credentials.json');
    const platform = options.platform ?? process.platform;
    const useKeyring = platform === 'darwin' || platform === 'linux';
    const readSecret = cachedSecretReader(options.readSecret ?? readOsSecret);
    const now = options.now ?? Date.now;

    const fromKeyring = (serverUrl: string, name: string | undefined) => {
        if (!useKeyring || !name) return undefined;
        // Codex hashes every remote server as type `http` with no headers.
        const raw = readSecret(CODEX_KEYRING_SERVICE, mcpServerStoreKey(name, { type: 'http', url: serverUrl }));
        if (!raw) return undefined;
        try {
            const entry = JSON.parse(raw) as CodexKeyringEntry;
            if (entry.url !== undefined && entry.url !== serverUrl) return undefined;
            return {
                accessToken: entry.token_response?.access_token,
                refreshToken: entry.token_response?.refresh_token,
                expiresAtMs: entry.expires_at,
            };
        } catch {
            return undefined;
        }
    };

    const fileEntries = () => (readJsonObject(file) ?? {}) as Record<string, CodexFileEntry>;
    const matches = (entry: CodexFileEntry | undefined, serverUrl: string, server?: McpServerRef) =>
        !!entry && entry.server_url === serverUrl && (!server?.name || entry.server_name === server.name);

    const find = (serverUrl: string, server: McpServerRef | undefined) =>
        fromKeyring(serverUrl, server?.name) ?? pickBest(Object.values(fileEntries())
            .filter(entry => matches(entry, serverUrl, server))
            .map(entry => ({ accessToken: entry.access_token, refreshToken: entry.refresh_token, expiresAtMs: entry.expires_at })));

    return {
        provider: 'codex',
        location: useKeyring ? `Keyring: ${CODEX_KEYRING_SERVICE} (fallback ${file})` : file,
        getAuthInfo: (serverUrl, transport, server) => {
            if (!serverUrl || !isRemoteTransport(transport)) return { status: 'not-required' };
            return authInfoFromToken(find(serverUrl, server), now()).info;
        },
        getAccessToken: (serverUrl, server) => authInfoFromToken(find(serverUrl, server), now()).accessToken,
        clear: (serverUrl, server) => {
            const entries = fileEntries();
            const doomed = Object.keys(entries).filter(key => matches(entries[key], serverUrl, server));
            if (doomed.length === 0) return false;
            for (const key of doomed) delete entries[key];
            writeJsonObject(file, entries);
            readSecret.invalidate();
            return true;
        },
    };
}
