import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createClaudeMcpOAuthStore, CLAUDE_KEYCHAIN_SERVICE, mcpServerStoreKey } from '../../src';

const URL = 'http://127.0.0.1:8765/mcp';
const NOW = 1_797_000_000_000;
const KEY = 'fixture|c52143f84584caf9';

// Shape captured from Claude Code 2.1.327 after `claude mcp login fixture`
// against a local OAuth MCP server.
const ENTRY = {
    serverName: 'fixture', serverUrl: URL, accessToken: 'fixture-access',
    discoveryState: { authorizationServerUrl: 'http://127.0.0.1:8765', oauthMetadataFound: true, authServerMetadataUrl: null },
    clientId: 'fixture-client', issuer: 'http://127.0.0.1:8765', redirectUri: 'http://localhost:54615/callback',
    refreshToken: 'fixture-refresh', expiresAt: NOW + 3_600_000, scope: 'mcp.read',
};

let home: string;
const credentials = () => path.join(home, '.claude', '.credentials.json');
function writeCredentials(value: unknown, file = credentials()): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
}
const store = (extra: Parameters<typeof createClaudeMcpOAuthStore>[0] = {}) =>
    createClaudeMcpOAuthStore({ homeDir: home, platform: 'linux', env: {}, now: () => NOW, ...extra });

beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-mcp-oauth-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

describe('mcpServerStoreKey', () => {
    it('matches the key Claude Code and Codex wrote for the fixture server', () => {
        expect(mcpServerStoreKey('fixture', { type: 'http', url: URL })).toBe(KEY);
        expect(mcpServerStoreKey('fixture', { type: 'http', url: URL, headers: { 'X-A': '1' } })).not.toBe(KEY);
    });
});

describe('createClaudeMcpOAuthStore (credentials file)', () => {
    it('reads status and a valid token from mcpOAuth', () => {
        writeCredentials({ claudeAiOauth: { accessToken: 'login' }, mcpOAuth: { [KEY]: ENTRY } });
        const s = store();
        expect(s.provider).toBe('claude');
        expect(s.location).toBe(credentials());
        expect(s.getAuthInfo(URL, 'http')).toEqual({
            status: 'authenticated', expiresAt: Math.floor(ENTRY.expiresAt / 1000), hasRefreshToken: true,
        });
        expect(s.getAccessToken(URL)).toBe('fixture-access');
        expect(s.getAccessToken(URL, { name: 'fixture' })).toBe('fixture-access');
    });

    it('reports expired tokens and withholds them', () => {
        writeCredentials({ mcpOAuth: { [KEY]: { ...ENTRY, expiresAt: NOW + 30_000 } } });
        expect(store().getAuthInfo(URL).status).toBe('expired');
        expect(store().getAccessToken(URL)).toBeUndefined();
    });

    it('treats the tokenless stub written before sign-in as unknown', () => {
        writeCredentials({ mcpOAuth: { [KEY]: { serverName: 'fixture', serverUrl: URL, accessToken: '' } } });
        expect(store().getAuthInfo(URL).status).toBe('unknown');
    });

    it('returns not-required for stdio and unknown for other servers or no file', () => {
        expect(store().getAuthInfo(URL).status).toBe('unknown');
        writeCredentials({ mcpOAuth: { [KEY]: ENTRY } });
        expect(store().getAuthInfo(undefined, 'stdio').status).toBe('not-required');
        expect(store().getAuthInfo('https://other.example/mcp').status).toBe('unknown');
        expect(store().getAuthInfo(URL, 'http', { name: 'other' }).status).toBe('unknown');
    });

    it('honours CLAUDE_CONFIG_DIR', () => {
        const dir = path.join(home, 'custom');
        writeCredentials({ mcpOAuth: { [KEY]: ENTRY } }, path.join(dir, '.credentials.json'));
        expect(store({ env: { CLAUDE_CONFIG_DIR: dir } }).getAccessToken(URL)).toBe('fixture-access');
    });

    it('clear removes only that server and keeps the Claude login', () => {
        const other = { ...ENTRY, serverName: 'other', serverUrl: 'https://other.example/mcp' };
        writeCredentials({ claudeAiOauth: { accessToken: 'login' }, mcpOAuth: { [KEY]: ENTRY, 'other|1': other } });
        const s = store();
        expect(s.clear(URL)).toBe(true);
        expect(s.clear(URL)).toBe(false);
        const after = JSON.parse(fs.readFileSync(credentials(), 'utf8'));
        expect(after.claudeAiOauth).toEqual({ accessToken: 'login' });
        expect(Object.keys(after.mcpOAuth)).toEqual(['other|1']);
        if (process.platform !== 'win32') expect(fs.statSync(credentials()).mode & 0o777).toBe(0o600);
    });
});

describe('createClaudeMcpOAuthStore (macOS Keychain)', () => {
    it('reads the Keychain item first, with the default service and $USER account', () => {
        const calls: string[][] = [];
        const s = store({
            platform: 'darwin', env: { USER: 'yiheng' },
            readSecret: (service, account) => {
                calls.push([service, account]);
                return JSON.stringify({ mcpOAuth: { [KEY]: { ...ENTRY, accessToken: 'from-keychain' } } });
            },
        });
        writeCredentials({ mcpOAuth: { [KEY]: ENTRY } });
        expect(s.getAccessToken(URL)).toBe('from-keychain');
        expect(s.getAuthInfo(URL).status).toBe('authenticated');
        expect(calls).toEqual([[CLAUDE_KEYCHAIN_SERVICE, 'yiheng']]);
        expect(s.location).toContain('Keychain: Claude Code-credentials');
    });

    it('suffixes the service with the config dir hash when CLAUDE_CONFIG_DIR is set', () => {
        const dir = path.join(home, 'custom');
        let seen = '';
        store({ platform: 'darwin', env: { CLAUDE_CONFIG_DIR: dir, USER: 'a b' }, readSecret: (service, account) => {
            seen = `${service}/${account}`;
            return undefined;
        } }).getAuthInfo(URL);
        const suffix = createHash('sha256').update(dir.normalize('NFC')).digest('hex').slice(0, 8);
        expect(seen).toBe(`Claude Code-credentials-${suffix}/claude-code-user`);
    });

    it('falls back to the file when the Keychain has no entry for the server', () => {
        writeCredentials({ mcpOAuth: { [KEY]: ENTRY } });
        const s = store({ platform: 'darwin', env: { USER: 'u' }, readSecret: () => JSON.stringify({ mcpOAuth: {} }) });
        expect(s.getAccessToken(URL)).toBe('fixture-access');
    });

    it('does not touch the Keychain off macOS', () => {
        let called = false;
        store({ readSecret: () => { called = true; return undefined; } }).getAuthInfo(URL);
        expect(called).toBe(false);
    });
});
