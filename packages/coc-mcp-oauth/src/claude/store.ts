import { createHash } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import type { McpOAuthTokenStore, McpServerRef } from '../types';
import { readOsSecret, type OsSecretReader } from '../os-secret';
import { cachedSecretReader } from '../secret-cache';
import {
    authInfoFromToken, isRemoteTransport, mcpServerStoreKey, pickBest, readJsonObject, writeJsonObject,
} from '../shared';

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

interface ClaudeEntry {
    serverName?: string;
    serverUrl?: string;
    accessToken?: string;
    refreshToken?: string;
    expiresAt?: number;
}

/**
 * Claude Code's MCP OAuth tokens. They live under `mcpOAuth` in the same
 * credentials blob as the Claude login: the macOS Keychain item
 * `Claude Code-credentials` (suffixed `-<sha256(configDir)[:8]>` when
 * `CLAUDE_CONFIG_DIR` is set), or `<configDir>/.credentials.json` elsewhere
 * and as the macOS fallback. Keys are `<server name>|<hash>` and expiry is in
 * epoch milliseconds. Claude Code refreshes its own tokens, so this store
 * only reads them; `clear` edits the file and leaves Keychain entries alone.
 */
export function createClaudeMcpOAuthStore(options: ClaudeMcpOAuthStoreOptions = {}): McpOAuthTokenStore {
    const env = options.env ?? process.env;
    const homeDir = options.homeDir ?? os.homedir();
    const customConfigDir = options.configDir ?? env.CLAUDE_CONFIG_DIR;
    const configDir = customConfigDir || path.join(homeDir, '.claude');
    const file = path.join(configDir, '.credentials.json');
    const useKeychain = (options.platform ?? process.platform) === 'darwin';
    const service = CLAUDE_KEYCHAIN_SERVICE + (customConfigDir
        ? `-${createHash('sha256').update(configDir.normalize('NFC')).digest('hex').slice(0, 8)}`
        : '');
    const account = options.username ?? keychainAccount(env);
    const readSecret = cachedSecretReader(options.readSecret ?? readOsSecret);
    const now = options.now ?? Date.now;

    const entriesOf = (blob: Record<string, unknown> | undefined): Record<string, ClaudeEntry> => {
        const map = blob?.mcpOAuth;
        return map && typeof map === 'object' && !Array.isArray(map) ? map as Record<string, ClaudeEntry> : {};
    };

    const keychainBlob = (): Record<string, unknown> | undefined => {
        if (!useKeychain) return undefined;
        const raw = readSecret(service, account);
        if (!raw) return undefined;
        try { return JSON.parse(raw) as Record<string, unknown>; } catch { return undefined; }
    };

    const find = (serverUrl: string, transport: string | undefined, server: McpServerRef | undefined) => {
        const key = server?.name
            ? mcpServerStoreKey(server.name, { type: transport ?? 'http', url: serverUrl, headers: server.headers })
            : undefined;
        for (const entries of [entriesOf(keychainBlob()), entriesOf(readJsonObject(file))]) {
            const exact = key ? entries[key] : undefined;
            const candidates = exact ? [exact] : Object.values(entries).filter(entry =>
                entry?.serverUrl === serverUrl && (!server?.name || entry.serverName === server.name));
            const best = pickBest(candidates.map(entry => ({
                accessToken: entry.accessToken, refreshToken: entry.refreshToken, expiresAtMs: entry.expiresAt,
            })));
            if (best) return best;
        }
        return undefined;
    };

    return {
        provider: 'claude',
        location: useKeychain ? `Keychain: ${service} (fallback ${file})` : file,
        getAuthInfo: (serverUrl, transport, server) => {
            if (!serverUrl || !isRemoteTransport(transport)) return { status: 'not-required' };
            return authInfoFromToken(find(serverUrl, transport, server), now()).info;
        },
        getAccessToken: (serverUrl, server) => authInfoFromToken(find(serverUrl, undefined, server), now()).accessToken,
        clear: (serverUrl, server) => {
            const blob = readJsonObject(file);
            const entries = entriesOf(blob);
            const doomed = Object.keys(entries).filter(key =>
                entries[key]?.serverUrl === serverUrl && (!server?.name || entries[key].serverName === server.name));
            if (!blob || doomed.length === 0) return false;
            for (const key of doomed) delete entries[key];
            writeJsonObject(file, { ...blob, mcpOAuth: entries });
            readSecret.invalidate();
            return true;
        },
    };
}

/** Claude Code's Keychain account: `$USER`, else the OS user, else a fixed placeholder. */
function keychainAccount(env: NodeJS.ProcessEnv): string {
    let name: string | undefined;
    try { name = env.USER || os.userInfo().username; } catch { name = undefined; }
    return name && /^[a-zA-Z0-9._-]+$/.test(name) ? name : 'claude-code-user';
}
