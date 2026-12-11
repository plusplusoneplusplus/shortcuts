import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createCodexMcpOAuthStore, CODEX_KEYRING_SERVICE } from '../../src';

const URL = 'http://127.0.0.1:8765/mcp';
const NOW = 1_797_000_000_000;
const KEY = 'fixture|c52143f84584caf9';

// Shape captured from codex-cli 0.170.0 after `codex mcp add fixture --url ...`
// (auto mode with no keyring available falls back to this file).
const FILE_ENTRY = {
    server_name: 'fixture', server_url: URL, issuer: 'http://127.0.0.1:8765', client_id: 'fixture-client',
    access_token: 'fixture-access', expires_at: NOW + 3_600_000, refresh_token: 'fixture-refresh', scopes: ['mcp.read'],
};

let home: string;
const credentials = () => path.join(home, '.codex', '.credentials.json');
function writeCredentials(value: unknown): void {
    fs.mkdirSync(path.dirname(credentials()), { recursive: true });
    fs.writeFileSync(credentials(), JSON.stringify(value));
}
const store = (extra: Parameters<typeof createCodexMcpOAuthStore>[0] = {}) =>
    createCodexMcpOAuthStore({ homeDir: home, platform: 'win32', env: {}, now: () => NOW, ...extra });

beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mcp-oauth-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

describe('createCodexMcpOAuthStore (credentials file)', () => {
    it('reads status and a valid token', () => {
        writeCredentials({ [KEY]: FILE_ENTRY });
        const s = store();
        expect(s.provider).toBe('codex');
        expect(s.location).toBe(credentials());
        expect(s.getAuthInfo(URL, 'http')).toEqual({
            status: 'authenticated', expiresAt: Math.floor(FILE_ENTRY.expires_at / 1000), hasRefreshToken: true,
        });
        expect(s.getAccessToken(URL, { name: 'fixture' })).toBe('fixture-access');
        expect(s.getAuthInfo(URL, 'http', { name: 'other' }).status).toBe('unknown');
    });

    it('reports expiry, stdio and missing files', () => {
        expect(store().getAuthInfo(URL).status).toBe('unknown');
        writeCredentials({ [KEY]: { ...FILE_ENTRY, expires_at: NOW - 1 } });
        expect(store().getAuthInfo(URL).status).toBe('expired');
        expect(store().getAccessToken(URL)).toBeUndefined();
        expect(store().getAuthInfo(URL, 'stdio').status).toBe('not-required');
    });

    it('honours CODEX_HOME', () => {
        const dir = path.join(home, 'alt');
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ [KEY]: FILE_ENTRY }));
        expect(store({ env: { CODEX_HOME: dir } }).getAccessToken(URL)).toBe('fixture-access');
    });

    it('clear removes only that server', () => {
        writeCredentials({ [KEY]: FILE_ENTRY, 'other|1': { ...FILE_ENTRY, server_url: 'https://other.example/mcp' } });
        expect(store().clear(URL)).toBe(true);
        expect(store().clear(URL)).toBe(false);
        expect(Object.keys(JSON.parse(fs.readFileSync(credentials(), 'utf8')))).toEqual(['other|1']);
    });
});

describe('createCodexMcpOAuthStore (OS keyring)', () => {
    const keyringValue = JSON.stringify({
        server_name: 'fixture', url: URL, client_id: 'fixture-client',
        token_response: { access_token: 'from-keyring', token_type: 'bearer', refresh_token: 'r' },
        expires_at: NOW + 3_600_000,
    });

    it('looks up service and server key when the server name is known', () => {
        const calls: string[][] = [];
        const s = store({ platform: 'darwin', readSecret: (service, account) => {
            calls.push([service, account]);
            return keyringValue;
        } });
        expect(s.getAccessToken(URL, { name: 'fixture' })).toBe('from-keyring');
        expect(s.getAuthInfo(URL, 'sse', { name: 'fixture' }).hasRefreshToken).toBe(true);
        expect(calls[0]).toEqual([CODEX_KEYRING_SERVICE, KEY]);
    });

    it('falls back to the file without a name, a keyring hit, or on Windows', () => {
        writeCredentials({ [KEY]: FILE_ENTRY });
        let called = 0;
        const reader = () => { called++; return undefined; };
        expect(store({ platform: 'linux', readSecret: reader }).getAccessToken(URL)).toBe('fixture-access');
        expect(called).toBe(0);
        expect(store({ platform: 'linux', readSecret: reader }).getAccessToken(URL, { name: 'fixture' })).toBe('fixture-access');
        expect(called).toBe(1);
        expect(store({ readSecret: reader }).getAccessToken(URL, { name: 'fixture' })).toBe('fixture-access');
        expect(called).toBe(1);
    });

    it('ignores a keyring value stored for a different URL', () => {
        const s = store({ platform: 'darwin', readSecret: () => keyringValue.replace(URL, 'https://elsewhere/mcp') });
        expect(s.getAuthInfo(URL, 'http', { name: 'fixture' }).status).toBe('unknown');
    });
});
